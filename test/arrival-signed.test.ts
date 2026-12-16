import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createApp } from "../src/http/app.ts";
import { hash, OAuthStore } from "../src/http/oauth/store.ts";

import { createHmac, randomBytes } from "node:crypto";
const fixture=vi.hoisted(()=>({key:Buffer.alloc(0),verified:0, delivered:0, ref:""}));
vi.mock("../src/mail/events.ts",async importOriginal=>{
  const lib=await importOriginal<typeof import("../src/mail/events.ts")>();
  return {...lib, Arrivals:class extends lib.Arrivals{
    constructor(config:ConstructorParameters<typeof lib.Arrivals>[0]){
      super({...config,post:async (url,headers,raw)=>{
        if(url.hostname!=="receiver.example.test")throw Error("unexpected destination");
        const id=headers["webhook-id"], timestamp=headers["webhook-timestamp"];
        const mac=createHmac("sha256",fixture.key).update([id,timestamp,raw].join(".")).digest("base64");
        if(headers["webhook-signature"]!=="v1,"+mac || !headers["X-MCP-Subscription-Id"] || !id || !timestamp)throw Error("signature");
        const payload=JSON.parse(raw);
        if(payload.type==="verification"){ fixture.verified++; return {status:200,echo:payload.challenge}; }
        if(payload.eventId!==id || payload.name!=="mail.received" || Object.keys(payload.data).join()!=="message_ref"
           || !/^m_[a-zA-Z0-9_-]{32}$/.test(payload.data.message_ref))throw Error("payload");
        fixture.delivered++; fixture.ref=payload.data.message_ref;
        return {status:204};
      }});
    }
  }};
});

test("authenticated HTTP subscription through synthetic IMAP and signed delivery, resolution and unsubscribe",async ()=>{
  const wrongAudience=false;
  fixture.key=randomBytes(32);
  let next=4,wake:(()=>void)|undefined,closed=false;
  const box={mailbox:{uidValidity:7},status:async()=>({uidValidity:7,uidNext:next}),search:async()=>[4]};
  const pool={
    withClient:(fn:(b:typeof box)=>unknown)=>fn(box),
    withMailbox:(folder:string,fn:(b:typeof box)=>unknown,opt:{readOnly:boolean})=>{
      if(folder!=="INBOX"||!opt.readOnly)throw Error("read-only inbox required");
      return fn(box);
    },
    arrivalListener:async (cb:()=>void)=>{wake=cb;return {usable:true,close:()=>{closed=true;}}}
  };
  const dir=mkdtempSync(join(tmpdir(),"facteur-http-fixture-"));
  vi.stubEnv("FACTEUR_EVENTS_ENABLED","1");
  vi.stubEnv("FACTEUR_EVENTS_GRANT_ID","owner-fixture");
  vi.stubEnv("FACTEUR_EVENTS_HOST","receiver.example.test");
  const base="https://facteur.example.test", now=Date.now();
  const store=new OAuthStore(join(dir,"oauth.json"));
  for (const id of ["owner-fixture","other-fixture"]) {
    store.addGrant({id,client_id:id,scopes:["mail.read"],resource:(id==="owner-fixture" && wrongAudience ? "https://different.example.test" : base)+"/mcp",created_at:now,
      access_hash:hash(id),access_expires:now+60000,refresh_hash:hash(id+"-refresh"),refresh_expires:now+120000});
  }
  const cfg={dataDir:dir,identities:[],timeZone:"UTC",http:{publicUrl:base,sessionDays:30,trustProxy:false,adminPassword:"fixture-no-real-account"}};
  const svc=createApp(cfg as never,{cfg,mail:{pool,account:"fixture@example.test"}} as never);
  const srv=svc.app.listen(0,"127.0.0.1");
  try {
    await new Promise<void>((ok,fail)=>{srv.once("listening",ok);srv.once("error",fail);});
    const addr=srv.address(); if(!addr||typeof addr==="string")throw new Error("Missing address");
    const rpc=async (method:string,params:unknown={},owner="owner-fixture", modern=false)=>{
      const response=await fetch("http://127.0.0.1:"+addr.port+"/mcp",{
        method:"POST",headers:{authorization:"Bearer "+owner,accept:"application/json, text/event-stream","Content-Type":"application/json","MCP-Protocol-Version":modern?"2026-07-28":"2025-03-26",...(modern&&{"Mcp-Method":method})},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method,params:modern?{...(params as object),_meta:{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{name:"fixture",version:"0.1"}}}:params}),
      });
      const raw=await response.text();
      const json=response.headers.get("content-type")?.includes("text/event-stream")
        ? raw.split(/\r?\n/).filter(s=>s.startsWith("data: ")).at(-1)?.slice(6)
        : raw;
      if(!json)throw new Error("Missing JSON-RPC result");
      return JSON.parse(json) as {result?:{events?:{name:string}[];capabilities?:{events?:object};tools?:{name:string}[]};error?:{code:number};status?:number};
    };
    const init={protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"fixture",version:"0.1"}};
    const expected=wrongAudience?undefined:{};
    expect((await rpc("initialize",init)).result?.capabilities?.events).toEqual(expected);
    expect((await rpc("server/discover",{},"owner-fixture",true)).result?.capabilities?.events).toEqual(expected);
    expect((await rpc("events/list")).result?.events?.map(x=>x.name)).toEqual(wrongAudience?undefined:["mail.received"]);
    expect((await rpc("tools/list")).result?.tools?.some(x=>x.name==="resolve_mail_arrival")).toBe(!wrongAudience);
    expect((await rpc("initialize",init,"other-fixture")).result?.capabilities?.events).toBeUndefined();
    expect((await rpc("events/list",{},"other-fixture")).error?.code).toBe(-32601);
    expect((await rpc("events/subscribe",{name:"mail.received",arguments:{},delivery:{mode:"webhook",url:"http://localhost",secret:"invalid"}})).error?.code).toBe(wrongAudience?-32601:-32602);
    const delivery={mode:"webhook",url:"https://receiver.example.test/fixture"};
    const baseArgs={name:"mail.received",arguments:{},delivery};
    const sub={...baseArgs,delivery:{...delivery,secret:"whsec_"+fixture.key.toString("base64")}};
    expect((await rpc("events/subscribe",sub,"other-fixture")).error?.code).toBe(-32601);
    expect((await rpc("events/subscribe",sub)).result).toBeDefined();
    expect((await rpc("events/subscribe",sub)).result).toBeDefined();
    await vi.waitFor(()=>expect(wake).toBeDefined());
    expect(fixture.verified).toBe(1);
    expect(fixture.delivered).toBe(0);
    next=5;wake!();wake!();
    await vi.waitFor(()=>expect(fixture.delivered).toBe(1));
    const resolve={name:"resolve_mail_arrival",arguments:{message_ref:fixture.ref}};
    expect(JSON.stringify((await rpc("tools/call",resolve)).result).includes("INBOX/4")).toBe(true);
    expect((await rpc("events/unsubscribe",baseArgs)).result).toEqual({});
    await vi.waitFor(()=>expect(closed).toBe(true));
    next=6;wake!();
    expect(JSON.stringify((await rpc("tools/call",resolve)).result).includes("INBOX/4")).toBe(false);
    expect(fixture.delivered).toBe(1);
  } finally {
    await new Promise<void>((done)=>srv.close(()=>done()));
    await svc.close();
    vi.unstubAllEnvs();
    rmSync(dir,{recursive:true,force:true});
  }
});
