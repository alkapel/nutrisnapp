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
serve(2048,async(admin,user,body)=>{
  if(body.action==="redeem"){
    const code=typeof body.code==="string"?body.code.trim():"";
    if(!code||code.length>96)return fail("INVALID_CODE",400);
    if(!await consume(admin,user.id,"redeem",12))return fail("RATE_LIMIT_EXCEEDED",429);
    const {data,error}=await admin.rpc("nutri_redeem",{p_user:user.id,p_code:code});
    if(error)return fail("REDEMPTION_FAILED",503);
    if(!data)return fail("INVALID_CODE",400);
    return json({promo_until:data});
  }
  if(body.action==="delete"){
    if(body.confirmation!=="DELETE_MY_ACCOUNT"||body.confirmedUser!==user.id)return fail("CONFIRM_FIRST",400);
    const signedIn=Date.parse(user.last_sign_in_at);
    if(!Number.isFinite(signedIn)||Date.now()-signedIn>10*60*1000)return fail("SIGN_IN_AGAIN",403);
    // Only the verified caller's account. Application records follow the auth FK cascades.
    const {error}=await admin.auth.admin.deleteUser(user.id);
    if(error)return fail("DELETE_FAILED",503);
    return json({deleted:true});
  }
  return fail("INVALID_INPUT",400);
});
