// Bounded production local diagnostics. No native/HTTP global hooks or resource inspection.
const KEY = 'yancang.tt.production.diagnostic.v1';
const BUILD = 'TT-DIAGNOSTICS-3', LIMIT = 1024, MAX = 256 * 1024, WINDOW = 1200000, RETAIN = 86400000;
const prefixes = ['startup_cleanup','connection_cleanup','cancel_execution','notify_peer','registration_list','permission_off','registration_pause','registration_remove','proxy','registration_create','registration_activate','discover','permission_allow','queue','native_start','native_call','business','receipt','catalog_fetch','catalog_parse','pair','settings_load','settings_save','pair_cleanup','pair_proxy','client_identity','pair_registration_list','pair_registration_create','pair_registration_activate','pair_permission','pair_native_start','pair_native_call','pair_outcome','pair_response','pair_parse','pair_credentials','business_permission','identity_key','rpc','rpc_proxy','rpc_arguments','rpc_identity','rpc_outcome','rpc_response','rpc_parse','rpc_cancelled','receive','receive_validate','chunk_decode','chunk_validate','import_headers','import_http','import_parse','import_validate','finish_receipt','refresh','export','export_headers','export_http','export_read','export_validate','thumbnail','thumbnail_module','thumbnail_decode','thumbnail_canvas','catalog','catalog_headers','catalog_http','catalog_validate','catalog_sign','catalog_page','poll','settings','startup','action','cancel_action','diagnostic_export','import_form','pair_registration_list_validate','pair_registration_create_validate','pair_state','diagnostic_exporter_load','diagnostic_export_modern','diagnostic_export_legacy','diagnostic_export_custom'];
const stages = new Set(['page_start','visible','hidden','pagehide','click_connect','decode_ok','confirm','busy_guard','same_connection','local_detach','scope_stale','task_visible','result','retention_expired','pair_ready','pair_pending','pair_denied','pair_disabled','pair_other','runtime_capabilities','export_api_modern','export_api_legacy','export_api_custom', ...prefixes.flatMap(p => [p+'_begin',p+'_end',p+'_fail'])]);
const kinds = new Set(['none','connect','receive','send','cancel','disconnect','status','get','put','catalog','catalogStarted','catalogFailed','thumbnail','beginBusiness','finish','itemFailed','known_response','not_sent','outcome_unknown','other','to_tt','from_tt','uncorrelated_id','initialize_timeout','initialize_failed','call_timeout','call_cancelled','response_failed','invalid_response','unavailable','permission_or_connection','rejected','cancelled','unknown','stale_connection','stale_pair','proxy_enabled','host_unavailable','size_limit','export_failed','catalog_failed','timeout','abort','syntax','type','security','operation','diagnostic_export_unavailable','diagnostic_export_cancelled']);
const fields = new Set(['generation','call','current','hasTask','businessStarted','sameTask','accepted','attempt','span','parent','index','secureContext','subtle','random','uuid','outcome']);
function validEvent(e) {
    if (!e || Object.keys(e).some(k => !['seq','segment','ms','utc_ms','stage','kind',...fields].includes(k))) return false;
    if (!Number.isInteger(e.seq) || e.seq < 0 || !Number.isInteger(e.segment) || e.segment < 1 || !Number.isFinite(e.ms) || e.ms < 0 || !Number.isFinite(e.utc_ms) || e.utc_ms < 0 || !stages.has(e.stage) || !kinds.has(e.kind)) return false;
    return [...fields].every(k => e[k] === undefined || (k==='outcome'?['known_response','not_sent','outcome_unknown','other'].includes(e[k]):(['generation','call','attempt','span','parent','index'].includes(k) ? Number.isInteger(e[k]) && e[k] >= 0 && e[k] <= 2147483647 : typeof e[k] === 'boolean')));
}
const traceKeys=['schema','source','build','exported_utc_ms','clock_basis','retention_ms','segment_window_ms','event_limit','events','dropped','expired','rejected','pending_dropped','storage_state','restore_state','pending','prior_page_pending','last_failure','recent_failures','stopped','persistIncomplete','limitations'];
const number = v => Number.isFinite(v) && v>=0;
const pendingKeys=['stage','span',...fields,'kind','started_ms','started_utc_ms','waiting_ms'];
function validPending(p) {
    return p && Object.keys(p).every(k=>pendingKeys.includes(k)) && prefixes.includes(p.stage) &&
        number(p.started_ms) && number(p.started_utc_ms) && number(p.waiting_ms) &&
        validEvent({seq:0,segment:1,ms:0,utc_ms:0,...Object.fromEntries(Object.entries(p).filter(([k])=>fields.has(k)||k==='kind')),stage:p.stage+'_begin',kind:p.kind??'none'});
}
const limitations=['native_internals_not_observed','suspension_or_crash_may_lose_tail','device_clocks_may_differ','prior_page_pending_not_live'];
function validTrace(t) {
    return t && Object.keys(t).sort().join(',')===traceKeys.slice().sort().join(',') && t.schema===3 && t.source==='extension' && t.build===BUILD &&
        number(t.exported_utc_ms) && t.clock_basis==='device_wall_and_monotonic_not_cross_device_proof' && t.retention_ms===RETAIN && t.segment_window_ms===WINDOW && t.event_limit===LIMIT &&
        Array.isArray(t.events) && t.events.length<=LIMIT && t.events.every(validEvent) &&
        ['dropped','expired','rejected','pending_dropped'].every(k=>Number.isInteger(t[k])&&t[k]>=0) &&
        ['pending','prior_page_pending'].every(k=>Array.isArray(t[k])&&t[k].length<=128&&t[k].every(validPending)) &&
        (t.last_failure===null||validEvent(t.last_failure)) && Array.isArray(t.recent_failures)&&t.recent_failures.length<=32&&t.recent_failures.every(validEvent) &&
        ['unknown','available','unavailable','size_limit'].includes(t.storage_state) && ['empty','restored','discarded_incompatible_or_expired','restore_failed'].includes(t.restore_state) &&
        t.stopped===false && t.persistIncomplete===true && JSON.stringify(t.limitations)===JSON.stringify(limitations);
}
function classify(error) {
    // Inspect only in memory, project to fixed enum; never send exception text to the recorder.
    const text = typeof error?.message === 'string' ? error.message : typeof error === 'string' ? error : '';
    if (/expected id 1/.test(text) && /carried 0/.test(text)) return 'uncorrelated_id';
    if (text.includes('mcp.discovery_initialize_timeout') || text.includes('mcp.call_initialize_timeout')) return 'initialize_timeout';
    if (text.includes('mcp.discovery_initialize_failed') || text.includes('mcp.call_initialize_failed')) return 'initialize_failed';
    if (kinds.has(text)) return text;
    return ({AbortError:'abort',SyntaxError:'syntax',TypeError:'type',SecurityError:'security',OperationError:'operation'})[error?.name] ?? 'other';
}
export function createDiagnostic({ storage = undefined, clock = () => performance.now(), wall = () => Date.now(), download = null, loadExporter = () => import('../../../file-export.js') } = {}) {
    let born = wall(), origin = clock(), segment = 1, seq = 0, events = [], dropped = 0, lastSave = -Infinity, saveTimer = null, cleared = false, spanSequence = 0, pending = new Map(), lastFailure = null, storageState = 'unknown', restoreState = 'empty', expired = 0, rejected = 0, pendingDropped = 0, priorPending=[], recentFailures=[], failureCauses=new WeakMap();
    const important = e => e.stage.endsWith('_fail') || ['page_start','click_connect','local_detach','confirm','task_visible','retention_expired'].includes(e.stage) || e.stage==='result' && !['known_response','other'].includes(e.kind);
    try {
        if(storage===undefined)storage=globalThis.localStorage;
        const raw = storage?.getItem(KEY);
        if (raw && raw.length <= MAX + 128) {
            const s = JSON.parse(raw);
            if (Object.keys(s).sort().join(',') === 'born,trace' && Number.isFinite(s.born) && wall()-s.born >= 0 && wall()-s.born < RETAIN && validTrace(s.trace) && s.trace.events.filter(important).length<=256 && s.trace.events.filter(e=>!important(e)).length<=768) {
                born = s.born; events = s.trace.events; dropped = s.trace.dropped; restoreState='restored'; spanSequence=Math.max(0,...events.map(e=>e.span||0)); lastFailure=s.trace.last_failure; priorPending=[...s.trace.prior_page_pending,...s.trace.pending].slice(-128);recentFailures=s.trace.recent_failures;expired=s.trace.expired;rejected=s.trace.rejected;pendingDropped=s.trace.pending_dropped;
                seq = Math.max(0,...events.map(e=>e.seq)); segment = Math.max(0,...events.map(e=>e.segment))+1;
            } else { restoreState='discarded_incompatible_or_expired'; storage?.removeItem(KEY); if (Number.isFinite(s.born) && wall()-s.born >= RETAIN) events=[{seq:++seq,segment,ms:0,utc_ms:wall(),stage:'retention_expired',kind:'none'}]; }
        }
    } catch { restoreState='restore_failed'; storageState='unavailable'; try { storage?.removeItem(KEY); } catch {} }
    function expire() {
        if (wall()-born < 0 || wall()-born >= RETAIN) {
            expired+=events.length;failureCauses=new WeakMap();recentFailures=[];lastFailure=null;priorPending=[];born=wall(); origin=clock(); segment++; events=[];
            events.push({seq:++seq,segment,ms:0,utc_ms:wall(),stage:'retention_expired',kind:'none'});
        }
    }
    const snapshot = () => { expire(); const report={schema:3,source:'extension',build:BUILD,
        exported_utc_ms:wall(),clock_basis:'device_wall_and_monotonic_not_cross_device_proof',
        retention_ms:RETAIN,segment_window_ms:WINDOW,event_limit:LIMIT,events:events.map(e=>({...e})),
        dropped,expired,rejected,pending_dropped:pendingDropped,storage_state:storageState,restore_state:restoreState,
        pending:[...pending.values()].map(p=>({...p,waiting_ms:Math.max(0,Math.floor(clock()-p.started_ms))})),
        prior_page_pending:priorPending.map(p=>({...p})),recent_failures:recentFailures.map(e=>({...e})),last_failure:lastFailure?{...lastFailure}:null,stopped:false,persistIncomplete:true,
        limitations:[...limitations]};
        // Bound bytes as well as count so diagnostic saturation cannot prevent export.
        while(new TextEncoder().encode(JSON.stringify(report)).length>MAX-4096&&events.length){
            let at=events.findIndex(e=>!important(e));if(at<0)at=0;events.splice(at,1);dropped++;report.events=events.map(e=>({...e}));report.dropped=dropped;
        }
        return report; };
    function save() {
        saveTimer = null;
        if (cleared) return;
        try { const t = snapshot(); if (validTrace(t)) { const raw = JSON.stringify({born,trace:t}); if (raw.length <= MAX) { if(!storage) storageState='unavailable'; else {storage.setItem(KEY,raw);storageState='available';} } else storageState='size_limit'; } lastSave=clock(); } catch {storageState='unavailable';}
    }
    function event(stage, detail = {}) {
        try {
            expire();
            if (clock()-origin >= WINDOW || stage==='click_connect') { segment++; origin=clock(); }
            cleared=false;
            if (!stages.has(stage) || Object.keys(detail).some(k=>k!=='kind'&&!fields.has(k))) {rejected++;return;}
            const e = {seq:seq+1,segment,ms:Math.max(0,Math.floor(clock()-origin)),utc_ms:wall(),stage,kind:detail.kind??'none'};
            for (const k of fields) if (detail[k] !== undefined) e[k] = detail[k];
            if (!validEvent(e)) {rejected++;return;}
            seq++;
            if(stage.endsWith('_fail')) {lastFailure={...e};recentFailures.push({...e});if(recentFailures.length>32)recentFailures.shift();}
            const summary=important(e), same=events.map((v,i)=>important(v)===summary?i:-1).filter(i=>i>=0);
            if (same.length >= (summary?256:768)) { events.splice(same[0],1); dropped++; }
            events.push(e);
            if (clock()-lastSave >= 500) save(); else if (!saveTimer) saveTimer=setTimeout(save,500);
        } catch {}
    }
    async function run(stage, fn, detail = {}) {
        if(!prefixes.includes(stage)||Object.keys(detail).some(k=>k!=='kind'&&!fields.has(k))) {rejected++;return await fn();}
        const span=++spanSequence, safe={...detail,span};
        if(!validEvent({seq:0,segment:1,ms:0,utc_ms:0,stage:stage+'_begin',kind:detail.kind??'none',...safe})){rejected++;return await fn();}
        try {if(pending.size>=128){pending.delete(pending.keys().next().value);pendingDropped++;}
            pending.set(span,{stage,span,...detail,started_ms:clock(),started_utc_ms:wall()});event(stage+'_begin',safe);}catch{}
        try { const value=await fn(); event(stage+'_end',safe); return value; }
        catch(error) { recordFailure(stage,safe,error); throw error; }
        finally {try{pending.delete(span);if(!saveTimer)saveTimer=setTimeout(save,500);}catch{}}
    }
    function recordFailure(stage,safe,error) {
        const prior=error&&typeof error==='object'?(failureCauses.get(error)||failureCauses.get(error.cause)):null;event(stage+'_fail',{...safe,kind:classify(error)});
        if(prior)lastFailure=prior;else if(error&&typeof error==='object'&&lastFailure)failureCauses.set(error,lastFailure);save();
    }
    function step(stage, fn, detail = {}) {
        if(!prefixes.includes(stage)||Object.keys(detail).some(k=>k!=='kind'&&!fields.has(k))){rejected++;return fn();}
        const span=++spanSequence, safe={...detail,span}; event(stage+'_begin',safe);
        try {const value=fn();event(stage+'_end',safe);return value;}
        catch(error){recordFailure(stage,safe,error);throw error;}
    }
    function result(value, detail = {}) {
        let kind = ['known_response','not_sent','outcome_unknown'].includes(value?.outcome) ? value.outcome : 'other';
        const codes = {'mcp.call_initialize_timeout':'initialize_timeout','mcp.call_initialize_failed':'initialize_failed','mcp.call_timeout':'call_timeout','mcp.call_cancelled':'call_cancelled','mcp.call_response_failed':'response_failed'};
        event('result',{...detail,outcome:kind,kind:codes[value?.code]??kind});
    }
    function clear() { cleared=true; clearTimeout(saveTimer); saveTimer=null; events=[];failureCauses=new WeakMap();recentFailures=[];priorPending=[];dropped=0;expired=0;rejected=0;lastFailure=null;seq=0;born=wall();origin=clock();segment++;try{storage?.removeItem(KEY);}catch{} }
    async function exportFile() {
        expire();
        let deliver=download,stage='diagnostic_export_custom';
        if(!deliver) {
            const api=await run('diagnostic_exporter_load',loadExporter);
            if(typeof api.deliverBlob==='function'){deliver=api.deliverBlob;stage='diagnostic_export_modern';}
            else if(typeof api.downloadBlobWithRuntime==='function'){deliver=api.downloadBlobWithRuntime;stage='diagnostic_export_legacy';}
            else throw new Error('diagnostic_export_unavailable');
        }
        event(stage.replace('diagnostic_export_','export_api_'));
        const t=snapshot();if(!validTrace(t))throw new Error('diagnostic_export_unavailable');
        const text=JSON.stringify(t);if(new TextEncoder().encode(text).length>MAX)throw new Error('diagnostic_export_unavailable');
        const blob=new Blob([text],{type:'application/json'}),name='Yancang-TT-extension-diagnostic.json';
        // Select once by capability; never retry a failed native save through another API.
        await run(stage,async()=>{const delivered=await deliver(blob,name);
            if(delivered?.delivered===false||delivered?.completed===false)throw new Error('diagnostic_export_cancelled');
        });
        return text;
    }
    event('page_start');
    return {event,run,step,result,clear,exportFile,snapshot,save};
}
export function attachDiagnostic(panel) {
    const d=createDiagnostic();
    const controls=document.createElement('div');
    controls.className='yc-diagnostics';
    controls.innerHTML='<button class="menu_button" data-diag-export>导出诊断</button><button class="menu_button" data-diag-clear>清除记录</button>';
    const notice=document.createElement('output');
    notice.setAttribute('data-diag-notice','');
    panel.querySelector('[data-connection-actions]').append(controls);
    panel.querySelector('.inline-drawer-content').append(notice);
    controls.querySelector('[data-diag-export]').addEventListener('click',async()=>{try{await d.run('diagnostic_export',()=>d.exportFile());const t=d.snapshot();notice.textContent=t.events.length===0?'暂无联动记录':t.events.some(e=>e.stage==='retention_expired')?'此前记录已过期，已导出最近记录':'TT诊断已导出';}catch{notice.textContent='诊断未保存，记录仍保留';}});
    controls.querySelector('[data-diag-clear]').addEventListener('click',()=>{d.clear();notice.textContent='本次诊断已清除';});
    document.addEventListener('visibilitychange',()=>d.event(document.visibilityState==='visible'?'visible':'hidden'));
    window.addEventListener('pagehide',()=>{d.event('pagehide');d.save();});
    return d;
}
