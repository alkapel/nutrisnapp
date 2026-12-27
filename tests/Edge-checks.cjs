// Node 24+. Run with node tests/Edge-checks.cjs. All external services
// and auth actions are simulated. No live credentials or records are needed.
const path=require('node:path');
const vm=require('node:vm'),fs=require('node:fs'),assert=require('node:assert/strict');
const {stripTypeScriptTypes}=require('node:module');
const crypto=require('node:crypto').webcrypto;
const profile={age:31,subscription_status:'premium'};
let deleted=[],uses=[],events=[],info={id:'fixture',last_sign_in_at:new Date().toISOString()};
let missing=false, grant=true;
let template=null;
const mock={
  auth:{getUser:async()=>({data:{user:info}}),admin:{deleteUser:async id=>{deleted.push(id);return {}}}},
  from(table){return {select(){return this},eq(){return this},order(){return this},limit(){return {data:[{food_name:'chicken',meal_type:'lunch'}]}},maybeSingle(){return {data:profile}}}},
  async rpc(name,input){uses.push(input);return {data:name==='nutri_redeem'?'2030-01-01':grant}}
};
async function fake(url,options){
  events.push(url);
  if(url.includes('openrouter'))return Response.json({choices:[{message:{content:JSON.stringify({food_name_local:'Chicken rice',meal_type:'lunch',items:[{food_name_en:'chicken',estimated_grams:100},{food_name_en:'rice',estimated_grams:150}]})}}]});
  if(url.includes('googleapis')){
    if(template===null)template=options.body;
    assert.equal(options.body,template);
    assert.ok(!/chicken|lunch|fixture|2026-07-14|secret-note/.test(options.body));
    const text=JSON.stringify({en:'Sunny message',el:'Σύνοψη ημέρας'});
    return Response.json({candidates:[{content:{parts:[{text}]}}]});
  }
  if(url.includes('foods.search'))return Response.json({foods:{food:{food_id:url.includes('rice')?'2':'1'}}});
  if(url.includes('food.get')){
    const rice=url.includes('food_id=2');
    return Response.json({food:{servings:{serving:{metric_serving_unit:'g',metric_serving_amount:100,calories:rice?120:150,carbohydrate:rice?24:0,fat:rice?1:4,protein:missing&&rice?null:rice?4:26}}}});
  }
  throw Error('Unexpected request');
}
function load(kind){
 const context=vm.createContext({Response,Date,console,crypto,btoa,URLSearchParams,TextEncoder,AbortSignal,createClient:()=>mock,fetch:fake,Deno:{serve(fn){context.handler=fn},env:{get:()=> 'fixture'}}});
 const fn={vision:'foodvision-proxy',coach:'gemini-proxy',account:'nutri-account'}[kind];
 const src=fs.readFileSync(path.join(__dirname,'..','supabase','functions',fn,'index.ts'),'utf8').replace(/^import .*$/m,'');
 vm.runInContext(stripTypeScriptTypes(src),context);
 return async obj=>{
  const res=await context.handler(new Request('https://fixture.invalid',{method:'POST',headers:{authorization:'Bearer fixture'},body:JSON.stringify(obj)}));
  return {status:res.status,...await res.json()};
 };
}
(async()=>{
 const vision=load('vision'),account=load('account'),coach=load('coach');
 let img={base64Image:'YWJj',lang:'el',mimeType:'image/jpeg'};
 let v=await vision(img); assert.equal(v.calories,330);assert.equal(v.protein,32);assert.equal(v.portion_grams,250);assert.equal(uses[0].p_limit,30);
 missing=true;assert.equal((await vision(img)).status,422);missing=false;
 assert.equal((await vision({})).status,400);assert.equal(uses.length,2);
 grant=false;assert.equal((await vision(img)).status,429);grant=true;
 let c=await coach({lang:'el',day:'2026-07-14'});assert.match(c.candidates[0].content.parts[0].text,/Σύνοψη ημέρας.*Μεσημεριανό × 1/s);
 c=await coach({lang:'en',day:'2026-12-27',note:'secret-note'});
 assert.match(c.candidates[0].content.parts[0].text,/Sunny message.*Lunch × 1/s);
 profile.age=15;events=[];await coach({lang:'el'});assert.deepEqual(events,[]);
 profile.subscription_status='free';assert.equal((await coach({})).status,403);await vision(img);assert.equal(uses.at(-1).p_limit,3);
 assert.equal((await account({action:'redeem',code:'fixture'})).status,200);
 assert.equal((await account({action:'delete'})).status,400);assert.deepEqual(deleted,[]);
 let del={action:'delete',confirmedUser:'fixture',confirmation:'DELETE_MY_ACCOUNT'};
 assert.equal((await account(del)).deleted,true);assert.deepEqual(deleted,['fixture']);
 info.last_sign_in_at='2020-01-01';assert.equal((await account(del)).status,403);assert.equal(deleted.length,1);
 console.log('Edge assertions passed: composite photo, missing values, quotas, coach, age, premium, confirmation, recent sign-in. No real data or provider calls.');
})()
