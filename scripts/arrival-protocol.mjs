// Run with: node --test scripts/arrival-protocol.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Arrivals, publicIPv4 } from "../src/mail/events.ts";

const secret = "whsec_"+Buffer.alloc(32,5).toString("base64");
const url="https://receiver.example.test/events/fixture";
const req={name:"mail.received",arguments:{},delivery:{mode:"webhook",url,secret},cursor:null};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),"facteur-fixture-"));
  const state={now:1_800_000_000_000,validity:"21",next:88,access:true,receipt:200,badEcho:false,requests:[],bridgeFailed:false};
  const source={
    status:async()=>({validity:state.validity,next:state.next}),
    range:async(start,end,validity)=>{
      if(state.bridgeFailed)throw new Error("offline");
      assert.equal(validity,state.validity);
      return [start-1,...Array.from({length:end-start+1},(_,i)=>start+i),end,end+1];
    },
  };
  const make=()=>new Arrivals({dir,source,allowedHost:"receiver.example.test",key:"test-only",now:()=>state.now,
    allowed:g=>g==="owner"&&state.access,post:async (where,headers,body)=>{
      assert.equal(where.href,url);
      const event=JSON.parse(body);
      state.requests.push({event,headers,body});
      if(event.type==="verification")return {status:200,echo:state.badEcho?"wrong":event.challenge};
      return {status:state.receipt};
    }});
  let db=make();
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  return {state,dir,db,sub:(params=req)=>db.rpc("owner","events/subscribe",params),reopen:()=>{db.close();db=make();return db;}};
}
test("challenge and catalog, opaque payload, exact HMAC, no backlog or duplicate, grant-only lookup",async t=>{
  const {db,state,sub,dir}=fixture(t);
  const defs=await db.rpc("owner","events/list");
  assert.deepEqual(defs.events[0].payloadSchema.required,["message_ref"]);
  const a=await sub(); assert.equal(a.id,(await sub()).id);
  await db.tick(); assert.equal(state.requests.length,1);
  assert.equal(state.requests[0].event.type,"verification");
  state.next=89;await db.tick();await db.tick();assert.equal(state.requests.length,2);
  const item=state.requests[1];
  for(const {headers,body} of state.requests){
    const value=headers["webhook-id"]+"."+headers["webhook-timestamp"]+"."+body;
    assert.equal(headers["webhook-signature"],"v1,"+createHmac("sha256",Buffer.alloc(32,5)).update(value).digest("base64"));
    assert.equal(headers["X-MCP-Subscription-Id"],a.id);
  }
  assert.equal(item.headers["webhook-id"],item.event.eventId);
  assert.deepEqual(Object.keys(item.event.data),["message_ref"]);
  assert.match(item.event.data.message_ref,/^m_[a-zA-Z0-9_-]{32}$/);
  assert.equal(await db.lookup("other",item.event.data.message_ref),undefined);
  assert.equal(await db.lookup("owner",item.event.data.message_ref),"INBOX/88");
  const file=readFileSync(join(dir,"mail-events","outbox.sqlite"));
  assert.equal(file.includes(secret),false);assert.equal(file.includes(url),false);
});
test("reject non-public IPs, wrong grant, unknown filter, invalid secret, unexpected host, bad echo",async t=>{
  for(const ip of ["127.0.0.1","169.254.169.254","10.0.0.1","100.64.0.4","::1","192.0.2.1","172.16.0.1","192.168.0.1","224.0.0.1"])assert.equal(publicIPv4(ip),false);
  assert.equal(publicIPv4("8.8.8.8"),true);
  const {db,state,sub}=fixture(t);
  await assert.rejects(db.rpc("other","events/list"));
  await assert.rejects(sub({...req,arguments:{folder:"Sent"}}));
  for (const change of [{secret:"whsec_bad"},{url:"http://receiver.example.test"},{url:"https://other.example.test"},{url:url+"#fragment"},{url:"https://foo@receiver.example.test/"}])await assert.rejects(sub({...req,delivery:{...req.delivery,...change}}));
  assert.equal(state.requests.length,0);
  state.badEcho=true;await assert.rejects(sub(),{code:-32015});assert.equal(db.active(),false);
});
test("durable outbox and cursor, retries same event ID after restart, rotates key",async t=>{
  const {db,state,sub,reopen}=fixture(t);const original=await sub();state.next++;state.receipt=503;await db.tick();
  const back=reopen();await back.tick();assert.equal(state.requests.length,2);
  const renewed=await sub({...req,delivery:{...req.delivery,secret:"whsec_"+Buffer.alloc(32,7).toString("base64")}});
  assert.equal(renewed.id,original.id);state.now+=6000;state.receipt=204;await back.tick();
  const retry=state.requests.at(-1),first=state.requests[1];
  assert.equal(first.body,retry.body);assert.notEqual(first.headers["webhook-timestamp"],retry.headers["webhook-timestamp"]);
  assert.equal(retry.headers["webhook-signature"].split(" ").length,2);
  await back.tick();assert.equal(state.requests.length,4);
});
test("read failures retain cursor; mailbox reset never aliases old UID",async t=>{
  const {db,state,sub}=fixture(t);await sub();state.next+=2;state.bridgeFailed=true;
  await assert.rejects(db.tick());state.bridgeFailed=false;await db.tick();assert.equal(state.requests.length,3);
  const ref=state.requests[1].event.data.message_ref;
  state.validity="99";state.next=4;assert.equal(await db.lookup("owner",ref),undefined);
  await assert.rejects(db.tick());await db.tick();assert.equal(state.requests.length,3);
});
test("tolerates a stale UIDNEXT without moving the durable cursor backward",async t=>{
  const {db,state,sub}=fixture(t);await sub();state.next=90;await db.tick();
  state.next=88;await assert.rejects(db.tick());
  state.next=91;await db.tick();
  assert.equal(state.requests.length,4);
  const ref=state.requests.at(-1).event.data.message_ref;
  assert.equal(await db.lookup("owner",ref),"INBOX/90");
});
for (const mode of ["revocation","expiry","unsubscribe","410","413","redirect"])test("stops or does not retry: "+mode,async t=>{
  const {db,state,sub}=fixture(t);await sub({...req,ttlMs:10000});state.next++;
  if(mode==="revocation")state.access=false;
  if(mode==="expiry")state.now+=10001;
  if(mode==="unsubscribe"){
    for(let i=0;i<2;i++)await db.rpc("owner","events/unsubscribe",{...req,delivery:{mode:"webhook",url}});
  }
  if(mode==="410"||mode==="413"||mode==="redirect"){
    state.receipt=mode==="redirect"?302:Number(mode);await db.tick().catch(()=>{});
    state.now+=7000;await db.tick();assert.equal(state.requests.length,2);
  }else{await db.tick();assert.equal(state.requests.length,1);}
  if(mode!=="413"&&mode!=="redirect")assert.equal(db.active(),false);
});
