import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { OAuthStore } from "./oauth/store.ts";
import type { ImapPool } from "../mail/imap.ts";
import { mailEvents } from "../mail/arrival-adapter.ts";
import { validEventHost } from "../mail/events.ts";

type Selection = { grantId:string; host:string; slot:string };
export type EventPanel = { note:string; actions:{label:string; proof:string}[] };

// Grant selection is an owner operation, never an MCP tool or a change to OAuth.
export function eventSettings(dir:string,pool:ImapPool,store:OAuthStore,resource:string) {
  const external=["ENABLED","GRANT_ID","HOST"].some(k=>process.env["FACTEUR_EVENTS_"+k]!==undefined);
  const path=join(dir,"event-selection.json");
  let chosen:Selection|undefined;
  let pending:{host:string;until:number}|undefined;
  let listed=false,changing=false;
  let generation=randomBytes(24).toString("hex");
  function eligible(id:string) {
    return store.grants().some(g=>g.id===id && g.resource===resource &&
      g.refresh_expires>Date.now() && g.scopes.includes("mail.read") &&
      (g.access_scopes??g.scopes).includes("mail.read"));
  }
  function open(c:Selection){
    return mailEvents(join(dir,"event-"+c.slot),pool,store,resource,{
      ...c,
      observe(host){
        if(c===chosen && !c.host && (!pending||pending.until<=Date.now()))
          pending={host,until:Date.now()+600_000};
      },
      listed(){if(c===chosen)listed=true;},
    });
  }
  let current=external?mailEvents(dir,pool,store,resource):undefined;
  let invalid=false;
  if(!external && existsSync(path)){
    try{
      const c=JSON.parse(readFileSync(path,"utf8")) as Selection;
      if(!/^[a-f0-9]{32}$/.test(c.slot) || typeof c.grantId!=="string" ||
        (c.host!==""&&!validEventHost(c.host)))throw Error();
      chosen=c;
      if(eligible(c.grantId))current=open(c);
    }catch{invalid=true;}
  }

  function proof(action:string,id:string,host=""){
    return createHmac("sha256",store.secret).update(JSON.stringify(["event-choice",generation,action,id,host])).digest("hex");
  }
  function panel(id:string):EventPanel|undefined {
    if(external || invalid || changing || !eligible(id))return;
    const actions:EventPanel["actions"]=[];
    function add(label:string,action:string,host=""){actions.push({label,proof:proof(action,id,host)});}
    if(!chosen || !eligible(chosen.grantId)){
      add("Enable event discovery","discover");
      return {note:"Only this connection will see mail.received. Delivery stays off.",actions};
    }
    if(chosen.grantId!==id || !current)return;
    let note="";
    if(!chosen.host){
      if(pending && pending.until>Date.now()){
        note="A subscription requested HTTPS delivery to "+pending.host+". Approve only if you initiated it and verified this exact host. Mail stays off.";
        add("Approve "+pending.host+" for a test","approve",pending.host);
      } else {
        note=listed?"Events listed. Ask your app to subscribe to mail.received, then reload this page to review its destination.":
          "Discovery enabled. Rescan the MCP server in your app, then ask it to subscribe to mail.received. Reload here to review the destination.";
      }
    } else {
      const phase=current.phase(id);
      note="Destination: "+chosen.host+". ";
      if(phase==="live")note+="INBOX notifications enabled. Deliveries contain only opaque references.";
      else if(phase==="waiting")note+="Ask your app to subscribe again, then reload here. Only a signed verification challenge will be sent.";
      else {
        const key=current.activationKey(id);
        if(!key)note+="No valid verified subscription. Mail stays off.";
        else {
          note+="Signed verification passed. Alerts are off. Enable to send an opaque reference for each new INBOX message to this destination. No headers or body are included. This persists across renewals of this subscription until disabled, revoked or expired.";
          if(phase==="tested")add("I saw the test — enable INBOX alerts","confirm",key);
          else add("Enable INBOX alerts","enable",key);
          add("Send one synthetic event","test");
        }
      }
    }
    add("Turn off events","stop");
    return {note,actions};
  }
  async function change(id:string,value:string) {
    if(typeof value!=="string" || !panel(id)?.actions.some(a=>a.proof===value))return false;
    const key=current?.activationKey(id);
    const priorAction={stop:proof("stop",id),approve:proof("approve",id,pending?.host),
      test:proof("test",id),confirm:proof("confirm",id,key),enable:proof("enable",id,key)};
    changing=true;
    generation=randomBytes(24).toString("hex");
    try {
      if(!chosen || !eligible(chosen.grantId)){
        const next={grantId:id,host:"",slot:randomBytes(16).toString("hex")};
        const fresh=open(next);
        try{save(next);}catch{await fresh?.close(true);throw Error();}
        const prior=current;
        chosen=next;current=fresh;pending=undefined;listed=false;
        await prior?.close(true);
        return true;
      }
      if(value===priorAction.stop){
        unlinkSync(path);
        const old=current;
        current=undefined;chosen=undefined;pending=undefined;listed=false;
        await old?.close(true);
        return true;
      }
      if(!current || chosen.grantId!==id)return false;
      if(!chosen.host && pending && pending.until>Date.now() && value===priorAction.approve){
        const next={...chosen,host:pending.host};
        save(next);
        const old=current;
        current=undefined;pending=undefined;chosen=next;
        await old.close();
        current=open(next);
        return true;
      }
      if(chosen.host && value===priorAction.test)return await current.testDelivery(id);
      if(chosen.host && key && (value===priorAction.enable || value===priorAction.confirm))
        return await current.enableAlerts(id,key,value===priorAction.confirm);
      return false;
    } catch {return false;} finally {changing=false;}
  }
  function save(c:Selection){
    const tmp=path+"."+randomBytes(8).toString("hex");
    writeFileSync(tmp,JSON.stringify(c),{flag:"wx",mode:0o600});
    renameSync(tmp,path);
  }
  return {panel,change,get current(){return current;}};
}
