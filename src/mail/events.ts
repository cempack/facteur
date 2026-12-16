// Opt-in, single-instance pilot. An event contains only an opaque reference.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve4 } from "node:dns/promises";
import { request } from "node:https";
import { isIPv4 } from "node:net";
import { join } from "node:path";

const NAME = "mail.received";
const DAY = 86_400_000;
const definition = {
  name: NAME, description: "New message in INBOX. Resolve its opaque message_ref with resolve_mail_arrival. No body or headers are delivered.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: { type: "object", properties: { message_ref: { type: "string" } }, required: ["message_ref"], additionalProperties: false },
};
type Post = (url: URL, headers: Record<string,string>, body: string) => Promise<{status:number; echo?:string}>;
export type Snapshot = { validity: string; next: number };
export type Source = {
  status: () => Promise<Snapshot>;
  range: (start: number, end: number, validity: string) => Promise<number[]>;
};
type Inputs = {
  dir: string; key: string; allowedHost: string; allowed: (grant: string) => boolean;
  source: Source; post?: Post;
  // Owner-managed connections start paused, including on every new subscription.
  setup?: { observe: (host:string)=>void };
  now?: () => number;
};
type Credentials = { url: string; secret: string; previous?: string; rotateUntil?: number };
type Subscription = { id:string; owner:string; credentials:string; expires:number; checked:number; validity:string; next:number };
type Pending = { ref:string; sid:string; validity:string; uid:number; created:number; attempt:number; available:number };

function bad(message = "Invalid event parameters", code = -32602, reason?: string): never {
  throw Object.assign(new Error(message), { code, ...(reason && {data:{reason}}) });
}
function keyBytes(s: unknown): Buffer {
  if (typeof s !== "string" || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(s)) return bad();
  const b = Buffer.from(s.slice(6),"base64");
  if (b.length < 24 || b.length > 64 || b.toString("base64") !== s.slice(6)) return bad();
  return b;
}
export function signature(secret: string, id: string, timestamp:string, body:string) {
  return "v1,"+createHmac("sha256", keyBytes(secret)).update([id,timestamp,body].join(".")).digest("base64");
}
export function publicIPv4(ip:string) {
  if (!isIPv4(ip)) return false;
  const [a=0,b=0,c=0] = ip.split(".").map(Number);
  return a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a===100 && b>=64 && b<=127)
    && !(a===169 && b===254) && !(a===172 && b>=16 && b<=31)
    && !(a===192 && (b===168 || (b===0 && (c===0 || c===2)) || (b===88 && c===99)))
    && !(a===198 && (b===18 || b===19 || (b===51 && c===100))) && !(a===203 && b===0 && c===113);
}
export function validEventHost(host:string) {
  return typeof host==="string" && host.length<=253 && !isIPv4(host) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host);
}
function endpoint(value:unknown, host:string) {
  if (typeof value !== "string" || value.length>4096 || value.includes("#") || !URL.canParse(value)) return bad();
  const u = new URL(value);
  if (!host || u.protocol!=="https:" || u.username || u.password || u.port || u.hostname!==host || isIPv4(host) || host.includes(":")) return bad();
  return u;
}
// Resolve directly before connecting; never allow the HTTP stack to re-resolve or follow redirects.
const post: Post = async (url, headers, body) => {
  const addresses = await Promise.race([resolve4(url.hostname), new Promise<never>((_,reject) => {
    setTimeout(() => reject(new Error("DNS timeout")),3000).unref();
  })]);
  if (!addresses.length || !addresses.every(publicIPv4)) throw new Error("No validated address");
  return new Promise((resolve,reject) => {
    const req=request({
      host:addresses[0]!, servername:url.hostname, path:url.pathname+url.search, port:443, method:"POST",
      agent:false, rejectUnauthorized:true, headers:{...headers, host:url.hostname}, signal:AbortSignal.timeout(6000),
    }, res=>{
      let n=0; const parts:Buffer[]=[];
      res.on("error",reject);
      res.on("data",(part:Buffer)=>{ n+=part.length; if(n>4096) res.destroy(new Error("Oversize"));else parts.push(part); });
      res.on("end",()=>{
        let echo: string|undefined;
        try { const obj=JSON.parse(Buffer.concat(parts).toString()); if(typeof obj.challenge==="string") echo=obj.challenge; } catch {}
        resolve({status:res.statusCode??0,echo});
      });
    });
    req.on("error",reject); req.end(body);
  });
};
const iso=(n:number)=>new Date(n).toISOString();
const random=()=>randomBytes(24).toString("base64url");
function record(value:unknown):value is Record<string,unknown>{ return !!value && typeof value==="object" && !Array.isArray(value); }
export class Arrivals {
  private db:DatabaseSync;
  private now:()=>number;
  private cfg:Inputs;
  private key:Buffer;
  private busy=false;
  private tested?: { id:string; checked:number; until:number };
  private testing=false;
  private subscribing=new Set<string>();
  constructor(opts:Inputs){
    this.cfg=opts; this.now=opts.now??Date.now;
    this.key=createHmac("sha256",opts.key).update("facteur/mail.received/storage/v1").digest();
    const dir=join(opts.dir,"mail-events");
    mkdirSync(dir,{recursive:true,mode:0o700}); chmodSync(dir,0o700);
    const file=join(dir,"outbox.sqlite");
    this.db=new DatabaseSync(file); chmodSync(file,0o600);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS subs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,credentials TEXT NOT NULL,expires INTEGER,checked INTEGER,validity TEXT,next INTEGER);
      CREATE TABLE IF NOT EXISTS queue(ref TEXT PRIMARY KEY,sid TEXT REFERENCES subs(id) ON DELETE CASCADE,
        validity TEXT,uid INTEGER,created INTEGER,attempt INTEGER,available INTEGER, UNIQUE(sid,validity,uid));
      CREATE INDEX IF NOT EXISTS ready ON queue(available);`);
  }
  active(){return !!this.db.prepare("SELECT 1 FROM subs WHERE expires>? AND validity!='pending' LIMIT 1").get(this.now());}
  private pending(owner:string){
    const sub=this.db.prepare("SELECT * FROM subs WHERE owner=? AND validity='pending' AND expires>? LIMIT 1")
      .get(owner,this.now()) as unknown as Subscription|undefined;
    return this.cfg.setup && this.live(sub) ? sub : undefined;
  }
  phase(owner:string) {
    const sub=this.pending(owner);
    if(!sub)return this.active()?"live":"waiting";
    return this.tested?.id===sub.id && this.tested.checked===sub.checked && this.tested.until>this.now()?"tested":"pending";
  }
  async testDelivery(owner:string){
    const sub=this.pending(owner);
    if(!sub || this.testing)return false;
    this.testing=true;
    try{
      const eventId="evt_"+random();
      const response=await this.send(sub.id,this.decrypt(sub),eventId,{
        name:NAME,eventId,timestamp:iso(this.now()),cursor:null,data:{message_ref:"test_"+random()}
      });
      if(response.status===410)this.db.prepare("DELETE FROM subs WHERE id=? AND credentials=?").run(sub.id,sub.credentials);
      if(response.status<200 || response.status>=300 || this.pending(owner)?.credentials!==sub.credentials)return false;
      this.tested={id:sub.id,checked:sub.checked,until:this.now()+600_000};
      return true;
    }finally{this.testing=false;}
  }
  // Bind owner consent to this exact verified subscription, including credential rotations.
  activationKey(owner:string){
    const sub=this.pending(owner);
    if(!sub || !this.cfg.allowedHost || !Number.isSafeInteger(sub.checked) ||
       sub.checked<=0 || sub.checked>this.now() || sub.checked>=sub.expires)return;
    return createHmac("sha256",this.key)
      .update(JSON.stringify(["inbox-consent",owner,this.cfg.allowedHost,sub.id,sub.checked,sub.credentials]))
      .digest("hex");
  }
  async enableAlerts(owner:string,key:string,requireTest=false){
    const sub=this.pending(owner);
    const valid=()=>!!key && !this.testing && this.activationKey(owner)===key &&
      (!requireTest || this.phase(owner)==="tested");
    if(!sub || !valid())return false;
    // Recheck the stored HTTPS destination before accessing mailbox metadata.
    endpoint(this.decrypt(sub).url,this.cfg.allowedHost);
    const snap=await this.cfg.source.status();
    if(!valid())return false;
    const changed=this.db.prepare("UPDATE subs SET validity=?,next=? WHERE id=? AND validity='pending' AND credentials=?")
      .run(snap.validity,snap.next,sub.id,sub.credentials);
    this.tested=undefined;
    return changed.changes===1;
  }
  clear(){this.tested=undefined;this.db.exec("DELETE FROM subs");}
  close(){ this.db.close(); }
  private encrypt(id:string,cred:Credentials){
    const iv=randomBytes(12), c=createCipheriv("aes-256-gcm",this.key,iv); c.setAAD(Buffer.from(id));
    return Buffer.concat([iv,c.update(JSON.stringify(cred)),c.final(),c.getAuthTag()]).toString("base64");
  }
  private decrypt(row:Subscription):Credentials {
    const bytes=Buffer.from(row.credentials,"base64"), d=createDecipheriv("aes-256-gcm",this.key,bytes.subarray(0,12));
    d.setAAD(Buffer.from(row.id)); d.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]).toString());
  }
  private row(id:string){
    return this.db.prepare("SELECT * FROM subs WHERE id=?").get(id) as unknown as Subscription|undefined;
  }
  private live(s:Subscription|undefined):s is Subscription {
    return !!s && s.expires>this.now() && this.cfg.allowed(s.owner);
  }
  private async send(id:string,cred:Credentials,eventId:string,object:unknown){
    const when=String(Math.floor(this.now()/1000)), body=JSON.stringify(object);
    const sig=[signature(cred.secret,eventId,when,body)];
    if(cred.previous && (cred.rotateUntil??0)>this.now()) sig.push(signature(cred.previous,eventId,when,body));
    return (this.cfg.post??post)(endpoint(cred.url,this.cfg.allowedHost),{
      "content-type":"application/json","webhook-id":eventId,"webhook-timestamp":when,
      "webhook-signature":sig.join(" "),"X-MCP-Subscription-Id":id,
    },body);
  }
  async rpc(owner:string,method:string,params:unknown={}){
    if (!this.cfg.allowed(owner)) return bad("Unavailable",-32601);
    if(method==="events/list") return {events:[definition]};
    if(method!=="events/subscribe" && method!=="events/unsubscribe") return bad("Not found",-32601);
    if(!record(params) || params.name!==NAME || !record(params.arguments??{}) || Object.keys(params.arguments??{}).length
       || !record(params.delivery) || params.delivery.mode!=="webhook") return bad();
    if(this.cfg.setup && !this.cfg.allowedHost){
      if(method==="events/unsubscribe")return {};
      keyBytes(params.delivery.secret);
      const input=params.delivery.url;
      if(typeof input!=="string" || input.length>4096 || !URL.canParse(input))return bad();
      const host=new URL(input).hostname;
      if(!validEventHost(host))return bad();
      endpoint(input,host);
      // Do not persist the path, query or secret. No DNS, callback or IMAP here.
      this.cfg.setup.observe(host);
      return bad("CallbackEndpointError",-32015,"challenge_failed");
    }
    const url=endpoint(params.delivery.url,this.cfg.allowedHost).href;
    const id="sub_"+createHmac("sha256",this.key).update(JSON.stringify([owner,url,NAME,{}])).digest("base64url");
    if (this.subscribing.has(id)) return bad("Retry later",-32603);
    if(method==="events/unsubscribe"){
      this.db.prepare("DELETE FROM subs WHERE id=? AND owner=?").run(id,owner);
      if(this.tested?.id===id)this.tested=undefined;
      return {};
    }
    const ttl=params.ttlMs??DAY;
    if(typeof ttl!=="number"||!Number.isSafeInteger(ttl)||ttl<=0||params.cursor!=null) return bad();
    const secret=params.delivery.secret; keyBytes(secret);
    const cred:Credentials={url,secret:secret as string};
    if(this.cfg.setup && (this.subscribing.size ||
      this.db.prepare("SELECT 1 FROM subs WHERE expires>? AND id!=? LIMIT 1").get(this.now(),id)))return bad();
    this.subscribing.add(id);
    try {
      const row=this.row(id), old=this.live(row)?this.decrypt(row):undefined;
      const snapshot=old?null:this.cfg.setup?{validity:"pending",next:0}:await this.cfg.source.status();
      if(!old)this.tested=undefined;
      let checked=row?.checked??0;
      if(!old||old.secret!==secret||checked+300000<=this.now()){
        const challenge=random();
        const response=await this.send(id,cred,"v_"+random(),{type:"verification",challenge}).catch(()=>undefined);
        if(!response||response.status<200||response.status>=300||!response.echo||Buffer.byteLength(response.echo)!==Buffer.byteLength(challenge)
          ||!timingSafeEqual(Buffer.from(challenge),Buffer.from(response.echo))) return bad("CallbackEndpointError",-32015,"challenge_failed");
        checked=this.now();
      }
      if(!this.cfg.allowed(owner)) return bad("Unavailable",-32601);
      if(old && !this.live(this.row(id))) return bad("Expired; retry",-32603);
      if(old && old.secret!==secret){ cred.previous=old.secret; cred.rotateUntil=this.now()+300000; }
      else if(old?.previous&&(old.rotateUntil??0)>this.now()){ cred.previous=old.previous; cred.rotateUntil=old.rotateUntil; }
      const expires=this.now()+Math.min(ttl,DAY), encrypted=this.encrypt(id,cred);
      if(snapshot){
        this.db.prepare("INSERT OR REPLACE INTO subs VALUES (?,?,?,?,?,?,?)").run(id,owner,encrypted,expires,checked,snapshot.validity,snapshot.next);
      }else this.db.prepare("UPDATE subs SET credentials=?,expires=?,checked=? WHERE id=?").run(encrypted,expires,checked,id);
      return {id, refreshBefore:iso(expires),cursor:null,truncated:false};
    } finally { this.subscribing.delete(id); }
  }
  async lookup(owner:string,ref:string) {
    const row=this.db.prepare("SELECT * FROM queue WHERE ref=?").get(ref) as unknown as Pending|undefined;
    if(!row||row.created+7*DAY<this.now())return;
    const sub=this.row(row.sid);
    if(!this.live(sub)||sub.owner!==owner||(await this.cfg.source.status()).validity!==row.validity)return;
    const fresh=this.row(row.sid);
    if(this.live(fresh) && fresh.owner===owner && fresh.validity===row.validity)return "INBOX/"+row.uid;
  }
  private async scan(s:Subscription) {
    const snap=await this.cfg.source.status();
    if(snap.validity!==s.validity){
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("DELETE FROM queue WHERE sid=? AND validity!=?").run(s.id,snap.validity);
        this.db.prepare("UPDATE subs SET validity=?,next=? WHERE id=?").run(snap.validity,snap.next,s.id);
        this.db.exec("COMMIT");
      }catch(e){this.db.exec("ROLLBACK");throw e;}
      throw new Error("UID validity changed; reconcile mailbox");
    }
    if(snap.next<s.next)throw new Error("UIDNEXT unexpectedly decreased; keep cursor and reconcile mailbox");
    if(snap.next===s.next)return;
    const end=Math.min(snap.next-1,s.next+255),uids=await this.cfg.source.range(s.next,end,s.validity);
    const fresh=this.row(s.id);
    if(!this.live(fresh)||fresh.credentials!==s.credentials)return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for(const uid of uids){
        if(!Number.isSafeInteger(uid)||uid<s.next||uid>end)continue;
        this.db.prepare("INSERT OR IGNORE INTO queue VALUES(?,?,?,?,?,0,?)").run("m_"+random(),s.id,s.validity,uid,this.now(),this.now());
      }
      this.db.prepare("UPDATE subs SET next=? WHERE id=?").run(end+1,s.id);
      this.db.exec("COMMIT");
    }catch(e){this.db.exec("ROLLBACK");throw e;}
  }
  private async dispatch(p:Pending){
    const s=this.row(p.sid);
    if(!this.live(s)||s.validity!==p.validity)return;
    const eventId="evt_"+p.ref.slice(2);
    const result=await this.send(s.id,this.decrypt(s),eventId,{name:NAME,eventId,timestamp:iso(p.created),cursor:null,data:{message_ref:p.ref}}).catch(()=>({status:0}));
    const code=result.status;
    if(code===410){ this.db.prepare("DELETE FROM subs WHERE id=? AND credentials=?").run(s.id,s.credentials); return; }
    const ok=code>=200&&code<300;
    const retry=(!code||code===408||code===429||code>=500)&&p.attempt<7;
    const next=retry?this.now()+5000*2**p.attempt:ok?-1:-2;
    this.db.prepare("UPDATE queue SET available=?,attempt=attempt+1 WHERE ref=?").run(next,p.ref);
    if(!retry&&!ok)throw new Error("Delivery failed; reconcile mailbox");
  }
  async tick(){
    if(this.busy)return;
    this.busy=true;
    try{
      this.db.prepare("DELETE FROM queue WHERE created<?").run(this.now()-7*DAY);
      for(const s of this.db.prepare("SELECT * FROM subs").all() as unknown as Subscription[]){
        const id=s.id;
        if(!this.live(s)){this.db.prepare("DELETE FROM subs WHERE id=?").run(id);continue;}
        if(s.validity!=="pending")await this.scan(s);
      }
      const pending=this.db.prepare("SELECT * FROM queue WHERE available BETWEEN 0 AND ? ORDER BY created LIMIT 12").all(this.now()) as unknown as Pending[];
      for(const p of pending)await this.dispatch(p);
    }finally{this.busy=false;}
  }
}
