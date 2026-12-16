import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createApp } from "../src/http/app.ts";
import { hash, OAuthStore } from "../src/http/oauth/store.ts";

import { createHmac, randomBytes } from "node:crypto";
const fixture=vi.hoisted(()=>({key:Buffer.alloc(0),markers:0,verified:0, delivered:0, ref:""}));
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
        if(payload.eventId===id && payload.name==="mail.received" && Object.keys(payload.data).join()==="message_ref"
           && /^test_[a-zA-Z0-9_-]{32}$/.test(payload.data.message_ref)){
          fixture.markers++; fixture.ref=payload.data.message_ref;
          return {status:204};
        }
        if(payload.eventId!==id || payload.name!=="mail.received" || Object.keys(payload.data).join()!=="message_ref"
           || !/^m_[a-zA-Z0-9_-]{32}$/.test(payload.data.message_ref))throw Error("payload");
        fixture.delivered++; fixture.ref=payload.data.message_ref;
        return {status:204};
      }});
    }
  }};
});

test.each([false,true])("signed delivery, resolution and unsubscribe (dashboard=%s)",async dashboard=>{
  fixture.markers=fixture.verified=fixture.delivered=0;
  const wrongAudience=false;
  fixture.key=randomBytes(32);
  let next=4,wake:(()=>void)|undefined,closed=false;
  const box={mailbox:{uidValidity:7},status:async()=>({uidValidity:7,uidNext:next}),search:async()=>[4]};
  let statusReads=0;
  const pool={
    withClient:(fn:(b:typeof box)=>unknown)=>{statusReads++;return fn(box);},
    withMailbox:(folder:string,fn:(b:typeof box)=>unknown,opt:{readOnly:boolean})=>{
      if(folder!=="INBOX"||!opt.readOnly)throw Error("read-only inbox required");
      return fn(box);
    },
    arrivalListener:async (cb:()=>void)=>{wake=cb;return {usable:true,close:()=>{closed=true;}}}
  };
  const dir=mkdtempSync(join(tmpdir(),"facteur-http-fixture-"));
  vi.stubEnv("FACTEUR_EVENTS_ENABLED",dashboard?undefined:"1");
  vi.stubEnv("FACTEUR_EVENTS_GRANT_ID",dashboard?undefined:"owner-fixture");
  vi.stubEnv("FACTEUR_EVENTS_HOST",dashboard?undefined:"receiver.example.test");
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
    const root="http://127.0.0.1:"+addr.port;
    let cookie="";
    const page=async()=> (await fetch(root,{headers:{cookie}})).text();
    const proofFor=async (label:string)=>{
      const forms=(await page()).split("<form ").filter(f=>f.startsWith('method="post" action="/grants/owner-fixture/events"'));
      const form=forms.find(f=>f.split("</form>")[0]?.includes(label));
      const code=form?.match(/name="proof" value="([a-f0-9]+)"/)?.[1];
      if(!code)throw Error("Missing form: "+label);
      return code;
    };
    const action=async(proof:string,origin=base,session=cookie,id="owner-fixture")=>
      (await fetch(root+"/grants/"+id+"/events",{method:"POST",redirect:"manual",headers:{cookie:session,origin},body:new URLSearchParams({proof})})).status;
    if(dashboard){
      expect((await rpc("initialize",init)).result?.capabilities?.events).toBeUndefined();
      expect(await page().then(s=>s.includes("Enable event discovery"))).toBe(false);
      const login=await fetch(root+"/login",{method:"POST",redirect:"manual",headers:{origin:base},
        body:new URLSearchParams({password:cfg.http.adminPassword})});
      cookie=login.headers.get("set-cookie")?.split(";")[0]??"";
      const start=await proofFor("Enable event discovery");
      expect(await action(start,base,"")).toBe(403);
      expect(await action(start,"https://wrong.example.test")).toBe(403);
      expect(await action(start,base,cookie,"other-fixture")).toBe(409);
      expect(await action(start)).toBe(303);
      expect(await action(start)).toBe(409);
      expect(await page().then(s=>s.includes("Discovery enabled"))).toBe(true);
    }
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
    if(dashboard){
      expect(await page().then(s=>s.includes("Events listed"))).toBe(true);
      expect((await rpc("events/subscribe",sub)).error?.code).toBe(-32015);
      expect(fixture.verified+fixture.delivered+fixture.markers+statusReads).toBe(0);
      const html=await page();
      expect(html.includes("/fixture")||html.includes(sub.delivery.secret)).toBe(false);
      expect(await action(await proofFor("Approve receiver.example.test for a test"))).toBe(303);
      const other={...sub,delivery:{...sub.delivery,url:"https://other.example.test/secret-path"}};
      expect((await rpc("events/subscribe",other)).error?.code).toBe(-32602);
      expect(fixture.verified+statusReads).toBe(0);
    }
    expect((await rpc("events/subscribe",sub)).result).toBeDefined();
    expect((await rpc("events/subscribe",sub)).result).toBeDefined();
    if(dashboard){
      expect(wake).toBeUndefined();
      expect(await page().then(s=>s.includes("I saw the test"))).toBe(false);
      const testProof=await proofFor("Send one synthetic event");
      expect(await action(testProof)).toBe(303);
      expect(await action(testProof)).toBe(409);
      expect(fixture.markers).toBe(1);
      const marker={name:"resolve_mail_arrival",arguments:{message_ref:fixture.ref}};
      expect(JSON.stringify((await rpc("tools/call",marker)).result).includes("Synthetic notification test")).toBe(true);
      expect(statusReads).toBe(0);
      expect(wake).toBeUndefined();
      expect(await action(await proofFor("I saw the test"))).toBe(303);
      expect(await page().then(s=>s.includes("INBOX notifications enabled"))).toBe(true);
    }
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
    if(dashboard){
      expect(await action(await proofFor("Turn off events"))).toBe(303);
      expect((await rpc("initialize",init)).result?.capabilities?.events).toBeUndefined();
    }
  } finally {
    await new Promise<void>((done)=>srv.close(()=>done()));
    await svc.close();
    vi.unstubAllEnvs();
    rmSync(dir,{recursive:true,force:true});
  }
});
