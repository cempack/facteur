import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ImapFlow } from "imapflow";
import type { OAuthStore } from "../http/oauth/store.ts";
import type { ImapPool } from "./imap.ts";
import { Arrivals, type Source } from "./events.ts";
import { log } from "../log.ts";

export function mailEvents(dir:string, pool:ImapPool, store:OAuthStore, resource:string) {
  const grantId=process.env.FACTEUR_EVENTS_GRANT_ID, allowedHost=process.env.FACTEUR_EVENTS_HOST;
  if(!grantId || !allowedHost || process.env.FACTEUR_EVENTS_ENABLED!=="1")return;
  function allowed(id:string) {
    const grant=store.grants().find(g=>g.id===id);
    return !!(grant && grant.id===grantId && grant.resource===resource && grant.refresh_expires>Date.now() &&
        grant.scopes.includes("mail.read") && (grant.access_scopes??grant.scopes).includes("mail.read"));
  }
  const source:Source={
    status:()=>pool.withClient(async c=>{
      const s=await c.status("INBOX",{uidValidity:true,uidNext:true});
      if(!s || !s.uidValidity || !s.uidNext)throw new Error("Missing mailbox status");
      return {validity:String(s.uidValidity),next:s.uidNext};
    }),
    range:(start,end,validity)=>pool.withMailbox("INBOX",async c=>{
      if(!c.mailbox||String(c.mailbox.uidValidity)!==validity)throw new Error("Mailbox changed");
      const found=await c.search({uid:start+":"+end},{uid:true});
      if(!found)throw new Error("Search failed");
      return found;
    },{readOnly:true}),
  };
  const events=new Arrivals({dir,source,allowedHost,allowed,key:store.secret});
  let socket:ImapFlow|undefined, closed=false, running:Promise<void>|undefined;
  const tick=async ()=>{
    await events.tick();
    if(closed||!events.active()||!allowed(grantId!)){socket?.close(); socket=undefined; return;}
    if(!socket?.usable){
      socket=await pool.arrivalListener(wake);
      if(closed){socket.close(); return;}
      await events.tick(); // bridge the gap between status and listening
    }
  };
  let queued=false;
  function wake(){
    if(closed)return;
    if(running){queued=true;return;}
    running=tick().catch(()=>{log.warn("Facteur INBOX event check failed; keep fallback enabled");}).finally(()=>{
      running=undefined;
      if(queued){queued=false;wake();}
    });
  }
  const timer=setInterval(wake,60_000);
  timer.unref();
  wake();
  return {
    allowed,
    register(server:McpServer, owner:string) {
      server.registerTool("resolve_mail_arrival",{
        title:"Resolve an INBOX notification",
        description:"Convert an opaque mail.received reference to a mailbox ID. No headers, body or read flag changes.",
        inputSchema:z.object({message_ref:z.string().regex(/^m_[a-zA-Z0-9_-]{32}$/)}),
        annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      },async ({message_ref})=>{
        const id=await events.lookup(owner,message_ref);
        return {content:[{type:"text" as const,text:id??"Reference expired or unavailable."}],isError:!id};
      });
    },
    async dispatch(owner:string|undefined,body:Record<string,unknown>) {
      const id=body.id;
      const result={jsonrpc:"2.0",id:id??null};
      if(body.jsonrpc!=="2.0"||!(typeof id==="string"||typeof id==="number"))return {...result,error:{code:-32600,message:"Invalid request"}};
      if(!owner||!allowed(owner))return {...result,error:{code:-32601,message:"Not available"}};
      try{
        const data=await events.rpc(owner,String(body.method),body.params);
        if(body.method!=="events/list")wake();
        return {...result,result:data};
      }catch(e){
        const err=e as {code?:number;message:string;data?:unknown};
        if(err.code===-32602||err.code===-32601||err.code===-32015)return {...result,error:{code:err.code,message:err.message,data:err.data}};
        return {...result,error:{code:-32603,message:"Event setup failed"}};
      }
    },
    async close(){closed=true;clearInterval(timer);socket?.close();await running;events.close();},
  };
}
