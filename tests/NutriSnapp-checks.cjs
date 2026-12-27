/*
 * NutriSnapp | Offline regression checks for the single-file app
 * Node.js 20+    node tests/NutriSnapp-checks.cjs
 * Runs the inline JavaScript of your own trusted source file. Do not pass
 * untrusted HTML. Node's vm module is not a security sandbox.
 *
 * Each case starts fresh. FAIL means the expected behaviour wasn't observed.
 * ERROR means the test could not run. Adapt the harness if interfaces change.
 * No external packages, real user records, network services or CSS required.
 * This intentionally models only the subset of Supabase used here. It cannot
 * test database constraints, RPCs, triggers, auth, billing or actual rendering.
 */
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, '..', 'nutrisnapp', 'NutriSnapp-2.html'), 'utf8');
const code = src.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
if (!code?.includes('function saveMeal(')) throw Error('Expected the inline NutriSnapp application script');

function element() {
  const tokens = new Set();
  return {
    style: {}, value: '', textContent: '', childNodes: [], innerHTML: '',
    classList: {
      add(...names) { names.forEach(x => tokens.add(x)); },
      remove(...names) { names.forEach(x => tokens.delete(x)); },
      contains(x) { return tokens.has(x); },
      toggle(x, on) { if (on ?? !tokens.has(x)) tokens.add(x); else tokens.delete(x); }
    },
    getBoundingClientRect: () => ({width: 0}), querySelectorAll: () => [],
    addEventListener() {}, setAttribute() {}, hasAttribute: () => false, removeAttribute() {}, after() {}
  };
}

function database() {
  const db = {
    profiles: [{id: 'demo', username: 'Demo', calorie_goal: 2100, subscription_status: 'premium'}],
    daily_nutrition: [], food_entries: [], fail: '', calls: []
  };
  function from(table) {
    let mode = 'select', payload, single = false;
    const filters = [];
    return {
      select() { return this; },
      eq(k,v) { filters.push(r => r[k] === v); return this; },
      lte(k,v) { filters.push(r => r[k] <= v); return this; },
      gte(k,v) { filters.push(r => r[k] >= v); return this; },
      in(k,v) { filters.push(r => v.includes(r[k])); return this; },
      order() { return this; }, limit() { return this; },
      maybeSingle() { single = true; return this; },
      insert(v) { mode = 'insert'; payload = v; return this; },
      update(v) { mode = 'update'; payload = v; return this; },
      upsert(v) { mode = 'upsert'; payload = v; return this; },
      then(resolve, reject) {
        try {
          const key = table + '.' + mode;
          db.calls.push(key);
          if (db.fail === key || db.fail === 'all') return resolve({error:{message:'Offline'}, data:null});
          const rows = db[table].filter(r => filters.every(f => f(r)));
          if (mode === 'insert') {
            for (const row of structuredClone(payload)) {
              if (db[table].some(r => r.id === row.id || (table === 'daily_nutrition' &&
                r.user_id === row.user_id && r.log_date === row.log_date))) {
                return resolve({error:{code:'23505',message:'Duplicate'}, data:null});
              }
              db[table].push({id: db[table].length + 1, ...row});
            }
          }
          if (mode === 'update') rows.forEach(r => Object.assign(r, payload));
          if (mode === 'upsert') {
            const row = rows.find(r => r.id === payload.id);
            if (row) Object.assign(row, payload); else db[table].push(structuredClone(payload));
          }
          if (db.loseResponse === key) {
            db.loseResponse='';
            return resolve({error:{message:'Offline'}, data:null});
          }
          resolve({count: rows.length, data: structuredClone(single ? (rows[0] ?? null) : rows), error:null});
        } catch (e) { reject(e); }
      }
    };
  }
  return {db, supabase:{createClient:() => ({auth:{onAuthStateChange(callback) { db.authEvent = callback; }}, from})}};
}

async function setup() {
  const ids = Object.fromEntries([...src.matchAll(/ id="([^"]+)"/g)].map(m => [m[1], element()]));
  const errors = [];
  const ctx = vm.createContext({
    ...database(), crypto: require('node:crypto').webcrypto, performance, structuredClone, errors,
    console: {log() {}, warn() {}, error(e) { errors.push(String(e?.message || e)); }},
    document: {addEventListener() {}, documentElement:element(), getElementById:id=>ids[id],
               querySelectorAll:()=>[], querySelector:()=>null},
    localStorage: {getItem() {}, setItem() {}}, requestAnimationFrame() {},
    matchMedia:()=>({matches:false}), setTimeout() {}, setInterval() {},
    IntersectionObserver: class {observe() {}}
  });
  ctx.window = ctx;
  vm.runInContext(code, ctx, {filename: 'NutriSnapp-inline.js'});
  const run = script => vm.runInContext('(async()=>{'+script+'})()', ctx);
  await run(`
    currentUser = {id:'demo', email:'demo@example.invalid'};
    await loadUserData();
    window.meal = normalizeMeal({food_name:'Sample', calories:310, carbs:40, protein:15, fats:10});
  `);
  if (errors.length) throw Error(errors.join(', '));
  return run;
}

// Each case returns [condition, evidence]. The numeric fixtures are synthetic.
const cases = [

  ['Repeated clicks share one in-flight save', `
    renderMealResult(meal);
    await Promise.all([confirmPendingMeal(),confirmPendingMeal()]);
    return [db.food_entries.length===1 && db.daily_nutrition[0]?.meal_count===1, db.food_entries.length];`],
  ['Lost meal response retries without duplicating', `
    db.loseResponse='food_entries.insert';
    renderMealResult(meal); await confirmPendingMeal();
    if (!pendingMeal || db.food_entries.length!==1) return [false, 'missing initial write or draft'];
    await confirmPendingMeal();
    return [!pendingMeal && db.food_entries.length===1 && db.daily_nutrition[0]?.total_calories===310,db.food_entries.length];`],
  ['Lost day insert response does not double the total', `
    db.loseResponse='daily_nutrition.insert';
    renderMealResult(meal); await confirmPendingMeal(); await confirmPendingMeal();
    return [!pendingMeal && db.food_entries.length===1 && db.daily_nutrition[0]?.total_calories===310,db.daily_nutrition[0]?.total_calories];`],
  ['Lost day update response keeps an intentional second portion', `
    await saveMeal(meal);
    db.loseResponse='daily_nutrition.update';
    renderMealResult(meal); await confirmPendingMeal(); await confirmPendingMeal();
    const d=db.daily_nutrition[0];
    return [!pendingMeal && db.food_entries.length===2 && d.meal_count===2 && d.total_calories===620,d.total_calories];`],
  ['Concurrent inserts converge on one summary', `
    await Promise.all([saveMeal(meal),saveMeal({...meal,calories:230})]);
    const d=db.daily_nutrition[0];
    return [db.daily_nutrition.length===1 && db.food_entries.length===2 && d.meal_count===2 && d.total_calories===540,d.total_calories];`],
  ['A failed day lookup must not trigger an insert', `
    db.fail='daily_nutrition.select'; renderMealResult(meal); await confirmPendingMeal();
    if (db.calls.includes('daily_nutrition.insert') || !pendingMeal) return [false,'incorrect initial insert'];
    db.fail=''; await confirmPendingMeal();
    return [db.food_entries.length===1 && db.daily_nutrition[0]?.meal_count===1 && !pendingMeal,db.food_entries.length];`],
  ['Legacy profile counters are ignored on an empty day', `
    db.profiles[0].current_calories=540; await loadUserData();
    return [todayTotals.total_calories===0,todayTotals.total_calories];`],
  ['No invented estimates for missing or invalid data', `
    const bad=[{...meal,carbs:null},{...meal,protein:-1},{...meal,calories:Infinity},{...meal,fats:'  '},
      {...meal,source:'vision_estimate',calories:0,carbs:0,protein:0,fats:0}];
    const rejected=bad.filter(x=>{try {normalizeMeal(x);return false} catch {return true}}).length;
    return [rejected===bad.length,rejected];`],
  ['A complete serving is used as a single unit', `
    const m=normalizeMeal(mealFromOpenFoodFactsProduct({product_name:'Example',serving_size:'30 g',nutriments:{
      'energy-kcal_serving':120,carbohydrates_serving:18,proteins_serving:3,fat_serving:4,'energy-kcal_100g':400,proteins_100g:10}}));
    return [m.calories===120 && m.protein===3 && m.review.includes('30 g'),m.review];`],
  ['Incomplete product cannot be confirmed', `
    window.fetch=async()=>({ok:true,json:async()=>({status:1,product:{product_name:'Example',nutriments:{'energy-kcal_100g':120}}})});
    await lookupBarcode('12345678');
    return [!pendingMeal && $('barcode-message').textContent.includes('Incomplete'),$('barcode-message').textContent];`],
  ['Logout clears the draft and profile', `
    renderMealResult(meal); await db.authEvent('SIGNED_OUT',null);
    return [!pendingMeal && !userName && !$('username-input').value && !loadedDate, !!pendingMeal];`],
  ['Do not calculate adult targets for a minor', `
    loadProfileFormFromData({weight_kg:71,age:16,height_cm:174,gender:'female',activity_level:'light'});
    await recalculateCalorieGoal();
    return [calculateBMR()===null && !db.calls.includes('profiles.upsert'),$('profile-message').textContent];`],
  ['History keeps plain text intact', `
    const date=todayIsoDate();
    renderHistoryList([{log_date:date}],{[date]:[{food_name:'A & B',meal_type:'lunch'}]});
    return [$('history-list').innerHTML.includes('A &amp; B'),'food name'];`],
  ['Discard writes nothing', `
    renderMealResult(meal); discardPendingMeal();
    return [db.food_entries.length===0 && !pendingMeal, db.food_entries.length];`],
  ['Normal save updates the day once', `
    renderMealResult(meal); await confirmPendingMeal();
    const d=db.daily_nutrition[0];
    return [db.food_entries.length===1 && d?.meal_count===1 && d.total_calories===310 && !pendingMeal, d?.meal_count];`],
  ['A failed initial insert leaves the draft available', `
    db.fail='food_entries.insert'; renderMealResult(meal); await confirmPendingMeal();
    return [!!pendingMeal && !db.food_entries.length && !db.daily_nutrition.length, !!pendingMeal];`],
  ['Retry after a failed daily write records one meal', `
    db.fail='daily_nutrition.insert'; renderMealResult(meal); await confirmPendingMeal();
    db.fail=''; await confirmPendingMeal();
    const entries=db.food_entries.length, count=db.daily_nutrition[0]?.meal_count;
    return [entries===1 && count===1, {entries,count}];`],
  ['Failed refresh preserves the last known total and reports failure', `
    await saveMeal(meal); db.fail='all'; await refreshAppData();
    const total=$('ui-consumed-number').textContent, msg=$('scan-message').textContent;
    return [+total===310 && !msg.includes('Updated'), {total,msg}];`],
  ['New goal persists on home after a second meal', `
    await saveMeal(meal); $('calorie-goal-input').value='2200'; await saveCalorieGoal();
    await saveMeal(meal);
    const home=$('ui-goal').textContent, saved=db.profiles[0].calorie_goal;
    return [home.includes('2200') && saved===2200, {home,saved}];`],
  ['History uses the saved goal for a past day', `
    const date=addDaysIsoDate(todayIsoDate(),-1);
    renderHistoryList([{log_date:date,calorie_goal:1900,total_calories:350}],{});
    const text=$('history-list').innerHTML.replace(/<[^>]*>/g,' ').replace(/\\s+/g,' ');
    return [text.includes('1900'), text.slice(0,90)];`],
  ['Empty AI response cannot become a successful meal', `
    let result;
    try { result=normalizeMeal({}); } catch { return [true, 'rejected']; }
    return [!result || result.valid===false, result];`],
  ['Barcode uses a consistent serving or 100g basis', `
    const m=mealFromOpenFoodFactsProduct({product_name:'Example',serving_quantity:30,serving_size:'30 g',
      nutriments:{'energy-kcal_serving':120,'energy-kcal_100g':400,proteins_100g:10}});
    const {calories,protein}=m;
    return [(calories===120 && protein===3) || (calories===400 && protein===10),{calories,protein}];`],
  ['Unknown product clears the prior product and leaves feedback visible', `
    window.fetch=async()=>({ok:true,json:async()=>({status:1, product:{product_name:'Sample',nutriments:{'energy-kcal_100g':120,proteins_100g:4,fat_100g:4,carbohydrates_100g:17}}})});
    await lookupBarcode('12345678');
    if (!pendingMeal || $('barcode-product-name').value!=='Sample') return [false, 'First lookup failed'];
    const before=$('barcode-message').textContent;
    window.fetch=async()=>({ok:true,json:async()=>({status:0})}); await lookupBarcode('87654321');
    const name=$('barcode-product-name').value, after=$('barcode-message').textContent;
    return [!name && !!after && after!==before,{name,after}];`],
  ['Profile preserves stored decimals', `
    const p=sanitizeProfile({weight_kg:71.6,height_cm:174.5});
    return [p.weight_kg===71.6 && p.height_cm===174.5,[p.weight_kg,p.height_cm]];`],
  ['Recalculation reads current form values', `
    loadProfileFormFromData({weight_kg:71,age:30,height_cm:174,gender:'female',activity_level:'light'});
    const old=calculateBMR(); $('profile-age').value='45'; await recalculateCalorieGoal();
    return [userCalorieGoal!==old && profileData.age===45,{ageUsed:profileData.age}];`],
  ['Failed recalculation write does not display a success message', `
    loadProfileFormFromData({weight_kg:71,age:30,height_cm:174,gender:'female',activity_level:'light'});
    db.fail='profiles.upsert'; await recalculateCalorieGoal();
    const msg=$('profile-message').textContent;
    return [!!msg && !msg.includes('✓') && userCalorieGoal===2100,msg];`],
  ['Greek mode localizes goal and streak', `
    setLanguage('el'); renderTotals(); renderStreak(1);
    const labels=[$('ui-goal').textContent,$('ui-streak').textContent];
    return [labels.every(s=>!/(Goal|days?)/.test(s)),labels];`]
];

(async () => {
  let passed=0, errors=0;
  for (const [title, script] of cases) {
    try {
      const run=await setup();
      const [ok, detail]=await run(script);
      if (ok) passed++;
      console.log(ok ? 'PASS' : 'FAIL', title, JSON.stringify(detail));
    } catch (e) { errors++; console.error('ERROR', title, e.message); }
  }
  console.log({passed, failed:cases.length-passed-errors, errors});
  process.exitCode = errors ? 2 : passed===cases.length ? 0 : 1;
})();
