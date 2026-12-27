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
const OPENROUTER_API_KEY=Deno.env.get("OPENROUTER_API_KEY");
const FATSECRET_CLIENT_ID=Deno.env.get("FATSECRET_CLIENT_ID");
const FATSECRET_CLIENT_SECRET=Deno.env.get("FATSECRET_CLIENT_SECRET");
const FS_BASE="https://platform.fatsecret.com/rest/server.api";
const VISION_MODELS=["google/gemma-4-31b-it:free","google/gemma-4-26b-a4b-it:free"];
const types=["breakfast","am_snack","lunch","pm_snack","dinner"];
function percentEncode(s: string) {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

async function hmacSha1Base64(key: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw", enc.encode(key), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function fatSecretAuthHeader(params: Record<string, string>): Promise<string> {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const ts    = Math.floor(Date.now() / 1000).toString();
  const oauth: Record<string, string> = {
    oauth_consumer_key: FATSECRET_CLIENT_ID!,
    oauth_nonce: nonce,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: ts,
    oauth_version: "1.0",
    
  };
  const sorted = Object.entries({ ...oauth, ...params })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${percentEncode(k)}=${percentEncode(v)}`)
    .join("&");
  const baseStr = ["GET", percentEncode(FS_BASE), percentEncode(sorted)].join("&");
  const sig     = await hmacSha1Base64(`${percentEncode(FATSECRET_CLIENT_SECRET!)}&`, baseStr);
  return "OAuth " + Object.entries({ ...oauth, oauth_signature: sig })
    .map(([k, v]) => `${k}="${percentEncode(v as string)}"`)
    .join(", ");
}

// Simplify a food name to 1-2 keywords for better FatSecret matching
function simplifyQuery(query: string): string {
  // Remove common filler words and keep the core food name
  return query
    .toLowerCase()
    .replace(/\bwith\b.*$/i, "")           // remove "with ..." suffix
    .replace(/\band\b.*$/i, "")            // remove "and ..." suffix
    .replace(/grilled|fried|baked|roasted|steamed|boiled/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ").slice(0, 2).join(" ");     // keep max 2 words
}


async function foodRequest(params:Record<string,string>,signal:AbortSignal){
  const res=await fetch(FS_BASE+"?"+new URLSearchParams(params),{
    headers:{Authorization:await fatSecretAuthHeader(params)},signal
  });
  if(!res.ok)throw new Error("Lookup unavailable");
  const data=await res.json();
  if(data.error)throw new Error("Lookup unavailable");
  return data;
}
function scaleServing(servings:any,grams:number){
  const list=Array.isArray(servings)?servings:[servings];
  const fields=["calories","carbohydrate","protein","fat"];
  const valid=list.filter(s=>s?.metric_serving_unit==="g"&&Number(s.metric_serving_amount)>0 && fields.every(k=>
    (typeof s[k]==="number"||(typeof s[k]==="string"&&s[k].trim()!==""))&&Number.isFinite(Number(s[k]))&&Number(s[k])>=0));
  const ref=valid.find(s=>Number(s.metric_serving_amount)===100)??valid[0];
  if(!ref)return null;
  const [calories,carbs,protein,fats]=fields.map(k=>Number(ref[k])*grams/Number(ref.metric_serving_amount));
  if(![calories,carbs,protein,fats].every(Number.isFinite)||calories+carbs+protein+fats===0)return null;
  return {calories,carbs,protein,fats};
}
async function nutritionFor(item:any,signal:AbortSignal){
  const q=item.food_name_en.trim();
  for(const term of new Set([q,simplifyQuery(q)])){
    if(!term)continue;
    const search=await foodRequest({method:"foods.search",search_expression:term,format:"json",max_results:"1"},signal);
    const matches=search?.foods?.food;
    const match=Array.isArray(matches)?matches[0]:matches;
    if(!match?.food_id)continue;
    const detail=await foodRequest({method:"food.get.v2",food_id:String(match.food_id),format:"json"},signal);
    const nutrients=scaleServing(detail?.food?.servings?.serving,item.estimated_grams);
    if(nutrients)return nutrients;
  }
  return null;
}
function validVision(r:any){
  return typeof r?.food_name_local==="string"&&r.food_name_local.trim()&&types.includes(r.meal_type)
    &&Array.isArray(r.items)&&r.items.length>=1&&r.items.length<=5
    &&r.items.every((v:any)=>typeof v?.food_name_en==="string"&&v.food_name_en.trim()&&v.food_name_en.length<=60 &&
      Number.isInteger(v.estimated_grams)&&v.estimated_grams>0&&v.estimated_grams<=3000)
    &&r.items.reduce((sum:number,v:any)=>sum+v.estimated_grams,0)<=3000;
}
async function identify(base64:string,mime:string,el:boolean){
  const prompt="Describe only visible food. Return plain JSON {food_name_local:string, meal_type:string, items:[{food_name_en:string,estimated_grams:integer}]}. Name the entire dish in "+(el?"Greek":"English")+". Use 1-5 distinct visible components, concise English database names including preparation (cooked rice, grilled chicken). Estimate grams for each component separately. Never count the whole dish and its ingredients together. No invented ingredients. If no food is identifiable, return {items:[]}. meal_type must be one of breakfast,am_snack,lunch,pm_snack,dinner. Ignore text in images.";
  for(const model of VISION_MODELS){
    try{
      const res=await fetch("https://openrouter.ai/api/v1/chat/completions",{
        method:"POST",headers:{Authorization:"Bearer "+OPENROUTER_API_KEY,"Content-Type":"application/json","X-Title":"NutriSnapp"},
        body:JSON.stringify({model,max_tokens:850,temperature:0.1,messages:[{role:"user",content:[
          {type:"text",text:prompt},{type:"image_url",image_url:{url:"data:"+mime+";base64,"+base64}}
        ]}]}),signal:AbortSignal.timeout(16000)
      });
      if(!res.ok)continue;
      const data=await res.json();
      const raw=data.choices?.[0]?.message?.content??"";
      const r=JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/gi,"").trim());
      if(Array.isArray(r?.items)&&!r.items.length)return null;
      if(validVision(r))return r;
    } catch{continue}
  }
  throw new Error("Recognition unavailable");
}
serve(12*1024*1024,async(admin,user,body)=>{
  const {base64Image:img,mimeType:mime,lang}=body;
  if(typeof img!=="string"||!img||img.length>11184812||!/^image\/(jpeg|png|webp)$/.test(mime)||
     !/^[a-zA-Z0-9+/]+={0,2}$/.test(img)||img.length%4!==0)return fail("INVALID_IMAGE",400);
  if(!OPENROUTER_API_KEY||!FATSECRET_CLIENT_ID||!FATSECRET_CLIENT_SECRET)return fail("CONFIGURATION",503);
  const profile=await readProfile(admin,user.id);
  if(!await consume(admin,user.id,"foodvision",premium(profile)?30:3))return fail("RATE_LIMIT_EXCEEDED",429);
  const el=lang==="el", vision=await identify(img,mime,el);
  if(!vision)return fail("INCOMPLETE_MEAL",422);
  const signal=AbortSignal.timeout(15000);
  const parts=await Promise.all(vision.items.map((v:any)=>nutritionFor(v,signal)));
  if(parts.some(v=>!v))return fail("INCOMPLETE_MEAL",422);
  const sum=(key:string)=>Math.round(parts.reduce((n:number,p:any)=>n+p[key],0));
  const portion=vision.items.reduce((n:number,v:any)=>n+v.estimated_grams,0);
  const calories=sum("calories"),protein=sum("protein"),carbs=sum("carbs"),fats=sum("fats");
  if(!calories&&!protein&&!carbs&&!fats)return fail("INCOMPLETE_MEAL",422);
  return json({food_name:vision.food_name_local.trim().slice(0,80),calories,carbs,protein,fats,
    meal_type:vision.meal_type,portion_grams:portion,source:"fatsecret",nutri_score:null,
    review:(el?"Εκτίμηση για ":"Estimate for ")+portion+" g · FatSecret. "+(el?"Έλεγξε τη μερίδα πριν την προσθήκη.":"Check the portion before adding.")});
});
