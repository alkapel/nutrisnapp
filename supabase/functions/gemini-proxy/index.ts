import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const cors = {
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Headers":"authorization,x-client-info,apikey,content-type",
  "Access-Control-Allow-Methods":"POST, OPTIONS",
  "Cache-Control":"no-store"
};
function json(value:unknown, status=200) {
  return new Response(JSON.stringify(value),{status,headers:{...cors,"Content-Type":"application/json"}});
}
const fail=(code:string,status:number)=>json({error:{code,message:code}},status);
const url=Deno.env.get("SUPABASE_URL");
const key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const statuses=["premium","pro","paid","active","savior"];
const premium=(p:any)=>statuses.includes(String(p?.subscription_status??"").toLowerCase()) ||
  Date.parse(p?.promo_until)>Date.now();
async function consume(client:any,uid:string,kind:string,limit:number) {
  const {data,error}=await client.rpc("nutri_take_usage",{p_user:uid,p_kind:kind,p_limit:limit});
  if(error) throw new Error("Usage unavailable");
  return data===true;
}
function serve(maxBytes:number,handler:(client:any,user:any,body:any)=>Promise<Response>) {
  Deno.serve(async(req:Request)=>{
    if(req.method==="OPTIONS")return new Response(null,{status:200,headers:cors});
    if(req.method!=="POST")return fail("POST_REQUIRED",405);
    if(!url||!key)return fail("CONFIGURATION",503);
    if(Number(req.headers.get("content-length"))>maxBytes)return fail("TOO_LARGE",413);
    try {
      const token=req.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
      if(!token)return fail("SIGN_IN",401);
      const admin=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
      const {data,error}=await admin.auth.getUser(token);
      if(error||!data?.user)return fail("SIGN_IN",401);
      const uid=data.user.id;
      const raw=await req.text();
      if(new TextEncoder().encode(raw).length>maxBytes)return fail("TOO_LARGE",413);
      let body;
      try{body=JSON.parse(raw)}catch{return fail("INVALID_INPUT",400)}
      if(!body||typeof body!=="object"||Array.isArray(body))return fail("INVALID_INPUT",400);
      return await handler(admin,data.user,body);
    } catch {
      return fail("SERVICE_UNAVAILABLE",503);
    }
  });
}
async function readProfile(client:any,uid:string){
  const {data,error}=await client.from("profiles").select("age,subscription_status,promo_until").eq("id",uid).maybeSingle();
  if(error)throw new Error("Profile unavailable");
  return data;
}
const gemini=Deno.env.get("GEMINI_API_KEY");
// All users and both languages use the exact same request. No inputs from
// the account, device or diary are included in the Google request.
const templateRequest=JSON.stringify({
  contents:[{role:"user",parts:[{text:"Write a short, warm, neutral opening sentence for Sunny, a diary assistant introducing today's recorded entries. Return a JSON object with en (English) and el (Greek). Each sentence must be under 90 characters. No claims about the user, advice, judgments, questions, numbers or emoji."}]}],
  generationConfig:{temperature:0.5,maxOutputTokens:1024,responseMimeType:"application/json"}
});
async function opening(){
  if(!gemini)return null;
  for(const model of ["gemini-3.5-flash","gemini-flash-latest"]){
    try{
      const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/"+model+":generateContent",{
        method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":gemini},
        body:templateRequest,signal:AbortSignal.timeout(14000)
      });
      if(!response.ok){if(response.status===401||response.status===403)break;continue}
      const result=await response.json();
      const raw=result.candidates?.[0]?.content?.parts?.find((p:any)=>!p.thought&&p.text)?.text;
      const t=JSON.parse(raw);
      if([t.en,t.el].every(v=>typeof v==="string"&&v.trim()&&v.length<=90))return t;
    }catch{continue}
  }
  return null;
}
serve(32768,async(admin,user,body)=>{
  const profile=await readProfile(admin,user.id);
  if(!premium(profile))return fail("PREMIUM_REQUIRED",403);
  const el=body.lang==="el";
  const day=body.day||new Date().toISOString().slice(0,10);
  if(typeof day!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(day)) return fail("INVALID_DAY",400);
  const {data:rows,error}=await admin.from("food_entries").select("meal_type")
    .eq("user_id",user.id).eq("log_date",day).limit(1000);
  if(error)return fail("LOG_UNAVAILABLE",503);
  const reply=(text:string)=>json({candidates:[{content:{parts:[{text}]}}]});
  const total=(el?"Σημερινές καταχωρίσεις: ":"Entries today: ")+rows.length;
  if(!(profile.age>=18)||!rows.length)return reply(total);
  const labels:Record<string,string>=el
    ?{breakfast:"Πρωινό",am_snack:"Δεκατιανό",lunch:"Μεσημεριανό",pm_snack:"Απογευματινό",dinner:"Βραδινό"}
    :{breakfast:"Breakfast",am_snack:"Morning snack",lunch:"Lunch",pm_snack:"Afternoon snack",dinner:"Dinner"};
  const counts=Object.entries(labels).map(([k,label])=>{
    const n=rows.filter((row:any)=>row.meal_type===k).length;
    return n?label+" × "+n:"";
  }).filter(Boolean).join(" · ");
  if(!await consume(admin,user.id,"gemini",60))return fail("RATE_LIMIT_EXCEEDED",429);
  const intro=await opening();
  return reply([intro?.[el?"el":"en"]?.trim(),total,counts].filter(Boolean).join("\n"));
});
