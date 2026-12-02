// Independent interoperating extension. No TT implementation or model calls.
// Safe recent linkage diagnostics are available in ordinary builds.
let diagnostic = null, diagnosticCallSequence = 0, diagnosticLastTask = '';
const dEvent = (stage, detail = {}) => { try { diagnostic?.event(stage, { generation: connectionGeneration, ...detail }); } catch {} };
const dStep = (stage, fn, detail = {}) => diagnostic ? diagnostic.step(stage, fn, { generation: connectionGeneration, ...detail }) : fn();
const dResult = (result, detail = {}) => {try{diagnostic?.result(result,{generation:connectionGeneration,...detail});}catch{}};
const dRun = (stage, fn, detail = {}) => diagnostic ? diagnostic.run(stage, fn, { generation: connectionGeneration, ...detail }) : fn();
const TOOL = 'yancang_single_card';
const OWNER = 'yancang-tt-single-card-v1';
const CHUNK = 96 * 1024, MAX_CARD = 64 * 1024 * 1024;
const CATALOG_PAGE_SIZE = 24, CATALOG_FETCH_TIMEOUT_MS = 40_000;
const STORAGE_KEY = 'yancangTTRegistration';
const CLIENT_KEY = 'yancangAndroidClient', ENABLED_KEY = 'yancangAndroidEnabled';
const ENDPOINT = 'http://127.0.0.1:18771/mcp';
let pairGeneration = 0, pairQueue = Promise.resolve(), pairCallId = null, reconnectTimer = null, reconnectDelay = 1500, autoEnabled = true; // Nonsecret registration ID only.
let connection = null, registrationId = null, callId = null, busy = false, stopped = false;
let pollTimer = null, polling = false;
const receivingOperations = new Set(), attemptedImports = new Set();
let entries = new Map(), catalogRequest = '', catalogIdentityKey = null, lastDisplayedTask = '', lastImportedOperation = '';
let refreshNeeded = false, thumbnailBusy = false;
const serialCalls = { tail: Promise.resolve() };
let operationGeneration = 0, currentTask = null;
let connectionGeneration = 0, actionGeneration = 0, connecting = false, ready = false;
let startupCleanup = Promise.resolve(), connectionCleanup = Promise.resolve();
const captureConnection = () => ({ value: connection, registration: registrationId, generation: connectionGeneration });
const isCurrent = scope => scope.generation === connectionGeneration && scope.value === connection && scope.registration === registrationId;
const requireCurrent = scope => { if (!isCurrent(scope)) { dEvent("scope_stale", { generation: scope.generation, current: false }); throw new Error("stale_connection"); } };
const panel = document.createElement('div');
panel.id = 'yancang-tt';
panel.innerHTML = `<div class="inline-drawer">
<div class="inline-drawer-toggle inline-drawer-header"><b>砚藏联动</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
<div class="inline-drawer-content">
<div class="yc-actions" data-connection-actions><button data-action="enable" class="menu_button">开启自动连接</button><button data-action="disconnect" class="menu_button" hidden>关闭连接</button></div>
<div data-pending hidden></div><div class="yc-actions"><button data-action="cancel" class="menu_button" hidden>取消本次传输</button></div>
<output role="status">未连接</output>
<button data-action="refresh" class="menu_button" hidden>刷新角色列表</button>
<details data-backup hidden><summary>备用：发送TT当前角色</summary><button data-action="send" class="menu_button">发送当前角色至砚藏预览</button></details>
</div></div>`;
function updatePanel() {
    const connected = ready && !!connection;
    panel.querySelector('[data-action="disconnect"]').hidden = !autoEnabled && !connected;
    panel.querySelector('[data-action="enable"]').hidden = autoEnabled;
    panel.querySelector('[data-backup]').hidden = !connected || currentTask?.direction !== 'from_tt' || !!currentTask.entryId;
    const pending = connected && currentTask?.direction === 'to_tt';
    panel.querySelector('[data-pending]').hidden = !pending;
    panel.querySelector('[data-action="cancel"]').hidden = !connected || !currentTask;
    panel.querySelector('[data-action="refresh"]').hidden = !refreshNeeded;
}
const status = text => { panel.querySelector('output').textContent = text; updatePanel(); };
const host = () => {
    const h = window.__TAURITAVERN__;
    if (!h?.api?.mcp || !h?.invoke?.safeInvoke) throw new Error('host_unavailable');
    return h;
};
async function settingsModule() {return await dRun('settings_load',()=>import('../../../extensions.js'));}
async function requestHeaders() {return await dRun('settings_load',async()=>(await import('../../../../script.js')).getRequestHeaders());}
async function checkProxy() {
    const settings = await dRun('proxy', () => host().invoke.safeInvoke('get_tauritavern_settings'));
    const proxy = settings?.requestProxy ?? settings?.request_proxy;
    if (proxy?.enabled !== false) throw new Error('proxy_enabled');
}

async function forgetRegistration(id) {
    return await dRun('connection_cleanup', async () => {
    if (!id) return;
    const api = host().api.mcp;
    const record = (await dRun('registration_list', () => api.servers.list())).servers.find(s => s.id === id);
    // Never delete a registration not owned by this extension.
    if (record && record.displayName === OWNER && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(record.endpoint)) {
        await dRun('permission_off', () => api.tools.setPermission({ registrationId: id, nativeName: TOOL, permission: 'off' }));
        await dRun('registration_pause', () => api.servers.setState({ registrationId: id, state: 'paused' }));
        await dRun('registration_remove', () => api.servers.remove(id));
    }
    const module = await settingsModule();
    if (module.extension_settings[STORAGE_KEY] === id) {
        delete module.extension_settings[STORAGE_KEY];
        await dRun('settings_save',async()=>(await import('../../../../script.js')).saveSettingsDebounced());
    }
    }, {});
}
function disconnect(notify = true, invalidateAction = true) {
    pairGeneration++; clearTimeout(reconnectTimer);
    const scope = captureConnection(), execution = callId;
    // Detach before any native await: an old poll must not reanimate the UI,
    // and a queued call must never borrow a later registration/capability.
    dEvent('local_detach', { current: !!connection });
    connectionGeneration++; operationGeneration++;
    if (invalidateAction) actionGeneration++;
    clearTimeout(pollTimer); pollTimer = null;
    connection = null; registrationId = null; callId = null; currentTask = null;
    ready = false; connecting = false; stopped = true; polling = false;
    if (invalidateAction) busy = false;
    entries.clear(); catalogRequest = ''; catalogIdentityKey = null; serialCalls.tail = Promise.resolve();
    updatePanel();
    const cleanup = (async () => {
    if (execution) {
        try { await dRun('cancel_execution', () => host().invoke.safeInvoke('cancel_legacy_mcp_tool_call', { dto: { executionCallId: execution } })); } catch { /* No payload diagnostics. */ }
    }
    let peerEnded = false;
    if (notify && scope.value && scope.registration) {
        try { peerEnded = (await dRun('notify_peer', () => performCall('disconnect', {}, scope, true), { generation: scope.generation })).disconnected === true; } catch { /* An unreachable peer is not proof that its authorization ended. */ }
    }
    try { await forgetRegistration(scope.registration); } catch { /* Next startup retries the nonsecret owned ID. */ }
    return peerEnded;
    })();
    // A new pairing waits for old native teardown. Otherwise a late explicit
    // disconnect could detach a newly paired session.
    connectionCleanup = Promise.allSettled([connectionCleanup, cleanup]).then(() => {});
    return cleanup;
}
function call(action, extra = {}) {
    const scope = captureConnection();
    const call = ++diagnosticCallSequence;
    const waiting=dRun('queue',()=>serialCalls.tail,{kind:action,call,generation:scope.generation});
    const attempt=waiting.then(()=>performCall(action,extra,scope,false,call));
    serialCalls.tail = attempt.catch(() => {});
    return attempt;
}
async function performCall(action, extra = {}, scope = captureConnection(), detached = false, diagnosticCall = ++diagnosticCallSequence) {
    return await dRun('rpc', async () => {
    if (!detached) requireCurrent(scope);
    if (!scope.value || !scope.registration) throw new Error('permission_or_connection');
    await dRun('rpc_proxy',checkProxy,{call:diagnosticCall,kind:action});
    if (!detached) requireCurrent(scope);
    const argumentsJson = dStep('rpc_arguments',()=>{const value=JSON.stringify({sessionId:scope.value.sessionId,capability:scope.value.capability,action,clientRevision:3,...extra});if(new TextEncoder().encode(value).length>256*1024)throw Error('size_limit');return value;},{call:diagnosticCall,kind:action});
    const id=dStep('rpc_identity',()=>crypto.randomUUID(),{call:diagnosticCall,kind:action}); if (!detached) callId = id;
    let result;
    try {
        await dRun('native_start', () => host().invoke.safeInvoke('start_legacy_mcp_tool_call', { dto: { executionCallId: id } }), { kind: action, call: diagnosticCall, generation: scope.generation });
        if (!detached) requireCurrent(scope);
        result = await dRun('native_call', () => host().invoke.safeInvoke('call_legacy_mcp_tool', { locale: navigator.language || 'en', dto: {
            executionCallId: id, toolId: `mcp/${scope.registration}:${TOOL}`, argumentsJson,
        } }), { kind: action, call: diagnosticCall, generation: scope.generation });
        try { diagnostic?.result(result, { call: diagnosticCall, generation: scope.generation }); } catch {}
    } finally { if (callId === id) callId = null; }
    if (!detached) requireCurrent(scope);
    dStep('rpc_outcome',()=>{if(result.outcome!=='known_response')throw Error(result.outcome==='outcome_unknown'?'unknown':'permission_or_connection');},{call:diagnosticCall,kind:action});
    dStep('rpc_response',()=>{if(result.response?.kind!=='tool_result'||result.response.isError)throw Error('rejected');},{call:diagnosticCall,kind:action});
    let value;
    try { value = dStep('rpc_parse',()=>JSON.parse(result.response.structuredJson || result.response.textBlocks.map(b => b.text).join('')),{call:diagnosticCall,kind:action}); }
    catch(error) {throw new Error('invalid_response',{cause:error});}
    dStep('rpc_cancelled',()=>{if(value.operationCancelled)throw Error('cancelled');},{call:diagnosticCall,kind:action});
    return value;
    }, {kind:action,call:diagnosticCall,generation:scope.generation});
}
function encode(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
}
function pairAndroid() {
    if (connecting || ready) return Promise.resolve();
    const attempt=++pairGeneration;connecting=true;
    const work=pairQueue.then(()=>pairAttempt(attempt));pairQueue=work.catch(()=>{});return work;
}
async function pairAttempt(attempt) {
    return await dRun('pair', async () => {
    let module=null, localRegistration=null, created=false, execution=null;
    const pRun=(stage,fn)=>dRun(stage,fn,{attempt,kind:'connect'});
    const pStep=(stage,fn)=>dStep(stage,fn,{attempt,kind:'connect'});
    dEvent('runtime_capabilities',{attempt,secureContext:globalThis.isSecureContext===true,subtle:!!globalThis.crypto?.subtle,random:typeof globalThis.crypto?.getRandomValues==='function',uuid:typeof globalThis.crypto?.randomUUID==='function'});
    const active=()=>{if(attempt!==pairGeneration||!autoEnabled||module?.extension_settings[ENABLED_KEY]===false)throw Error('stale_pair');};
    const checked=async work=>{const value=await work;active();return value;};
    try {
        active();module=await checked(pRun('settings_load',settingsModule));
        await checked(pRun('pair_cleanup',()=>connectionCleanup)); await checked(pRun('pair_proxy',checkProxy));
        let client = module.extension_settings[CLIENT_KEY];
        if (!client || !/^[a-f0-9]{32}$/.test(client.clientId) || !/^[a-f0-9]{64}$/.test(client.secret)) {
            client=pStep('client_identity',()=>{const secret=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');return {clientId:crypto.randomUUID().replaceAll('-',''),secret};});
            module.extension_settings[CLIENT_KEY] = client;
            await checked(pRun('settings_save',async()=>(await import('../../../../script.js')).saveSettingsDebounced()));
        }
        if (!registrationId) {
            const prior = module.extension_settings[STORAGE_KEY];
            const listed=await checked(pRun('pair_registration_list',()=>host().api.mcp.servers.list()));
            const existing=pStep('pair_registration_list_validate',()=>listed.servers.find(row=>row.id===prior&&row.displayName===OWNER&&row.endpoint===ENDPOINT));
            if(!existing&&prior)await checked(forgetRegistration(prior));
            const registration = existing || await pRun('pair_registration_create',()=>host().api.mcp.servers.create({displayName:OWNER,endpoint:ENDPOINT,headers:{},protocolVersion:'2025-03-26'}));
            localRegistration=pStep('pair_registration_create_validate',()=>registration.id);created=!existing;active();registrationId=localRegistration;module.extension_settings[STORAGE_KEY]=localRegistration;
            await checked(pRun('settings_save',async()=>(await import('../../../../script.js')).saveSettingsDebounced()));
            await checked(pRun('pair_registration_activate',()=>host().api.mcp.servers.setState({registrationId:localRegistration,state:'active'})));
        }
        localRegistration=localRegistration||registrationId;active();
        await checked(pRun('discover', () => host().api.mcp.servers.discover(localRegistration)));
        await checked(pRun('pair_permission',()=>host().api.mcp.tools.setPermission({registrationId:localRegistration,nativeName:'yancang_android_pair',permission:'allow'})));
        execution=pStep('rpc_identity',()=>crypto.randomUUID());pairCallId=execution;
        await checked(pRun('pair_native_start',()=>host().invoke.safeInvoke('start_legacy_mcp_tool_call',{dto:{executionCallId:execution}})));
        const result=await checked(pRun('pair_native_call',()=>host().invoke.safeInvoke('call_legacy_mcp_tool', { locale: navigator.language || 'en',dto:{executionCallId:execution,toolId:`mcp/${localRegistration}:yancang_android_pair`,argumentsJson:JSON.stringify(client)}})));
        dResult(result,{attempt,kind:'connect'});
        pStep('pair_outcome',()=>{if(result.outcome!=='known_response')throw Error('unavailable');});
        pStep('pair_response',()=>{if(result.response?.kind!=='tool_result'||result.response.isError)throw Error('rejected');});
        const value=pStep('pair_parse',()=>JSON.parse(result.response.structuredJson||result.response.textBlocks.map(b=>b.text).join('')));
        const state=pStep('pair_state',()=>value.state);
        if(state!=='connected') { dEvent(['pending','denied','disabled'].includes(state)?'pair_'+state:'pair_other',{attempt});status(state==='pending'?'请在砚藏 中允许首次连接':state==='denied'?'砚藏 尚未允许此连接':'等待砚藏'); return; }
        const parsed=value.credentials;
        pStep('pair_credentials',()=>{if(!parsed||!Number.isInteger(parsed.port)||parsed.port!==18771||!/^[a-f0-9]{32}$/.test(parsed.sessionId)||!/^[a-f0-9]{64}$/.test(parsed.capability))throw Error('invalid_response');});
        await checked(pRun('business_permission',()=>host().api.mcp.tools.setPermission({registrationId:localRegistration,nativeName:TOOL,permission:'allow'})));
        const identityKey = await checked(pRun('identity_key',()=>crypto.subtle.importKey(
            'raw', new TextEncoder().encode(client.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
        )));
        active();connectionGeneration++;operationGeneration++;connection=parsed;stopped=false;ready=true;reconnectDelay=1500;
        catalogIdentityKey = identityKey;
        dEvent('pair_ready',{attempt});status('已连接砚藏');schedulePoll();
    } catch (error) {
        // Keep the cause even though automatic reconnect intentionally absorbs this rejection.
        try { await pRun('pair',()=>{throw error;}); } catch {}
        if(attempt!==pairGeneration){if(created&&localRegistration)await forgetRegistration(localRegistration).catch(()=>{});return;}
        connection=null;ready=false;status('等待砚藏，后台自动重连');reconnectDelay=Math.min(15000,Math.round(reconnectDelay*1.5));
    } finally {
        if(pairCallId===execution)pairCallId=null;
        if(attempt!==pairGeneration&&execution)await host().invoke.safeInvoke('cancel_legacy_mcp_tool_call',{dto:{executionCallId:execution}}).catch(()=>{});
        if(attempt===pairGeneration){connecting=false;clearTimeout(reconnectTimer);if(!ready&&module?.extension_settings[ENABLED_KEY]!==false)reconnectTimer=setTimeout(pairAndroid,reconnectDelay);}
    }
    }, {attempt});
}
async function taskFor(direction) {
    const info = await call('status');
    if (!info.task || info.task.direction !== direction || !/^[a-f0-9]{32}$/.test(info.task.operationId)) throw new Error('no_task');
    return info.task;
}
async function receive(task, scope, generation) {
    return await dRun('receive', async () => {
    requireCurrent(scope);
    if (stopped || generation !== operationGeneration) throw new Error('cancelled');
    dStep('receive_validate',()=>{if(task.businessStarted||attemptedImports.has(task.operationId)||task.operationId===lastImportedOperation)throw Error('unknown');if(!Number.isInteger(task.bytes)||task.bytes<8||task.bytes>MAX_CARD||task.chunkBytes!==CHUNK)throw Error('invalid_response');});
    const parts = [];
    const total = Math.ceil(task.bytes / CHUNK);
    for (let index = 0; index < total; index++) {
        if (stopped || generation !== operationGeneration) throw new Error('cancelled');
        const part = await call('get', { operationId: task.operationId, index });
        const bytes = dStep('chunk_decode',()=>Uint8Array.from(atob(part.chunk),c=>c.charCodeAt(0)),{index});
        dStep('chunk_validate',()=>{if(part.index!==index||bytes.length!==Math.min(CHUNK,task.bytes-index*CHUNK))throw Error('invalid_response');},{index});
        parts.push(bytes); status(`正在接收 ${index + 1} / ${total}`);
    }
    if (stopped || generation !== operationGeneration) throw new Error('cancelled');
    const body=dStep('import_form',()=>{const body=new FormData();body.set('avatar',new File(parts,'yancang-character.png',{type:'image/png'}));body.set('file_type','png');return body;});
    const headers=await dRun('import_headers',requestHeaders); delete headers['Content-Type'];
    requireCurrent(scope);
    if (stopped || generation !== operationGeneration) throw new Error('cancelled');
    attemptedImports.add(task.operationId);
    if (attemptedImports.size > 128) attemptedImports.delete(attemptedImports.values().next().value);
    await call('beginBusiness', { operationId: task.operationId });
    requireCurrent(scope);
    if (stopped || generation !== operationGeneration) throw new Error('unknown');
    // A dispatched business import must never be automatically retried.
    status('正在导入角色卡…');
    let result;
    try {
        const response = await dRun('business', () => {
            requireCurrent(scope);
            if (stopped || generation !== operationGeneration) throw new Error('unknown');
            return fetch('/api/characters/import', { method: 'POST', headers, body });
        });
        dStep('import_http',()=>{if(!response.ok)throw Error('unknown');});
        result=await dRun('import_parse',()=>response.json());
        dStep('import_validate',()=>{if(!result.file_name||result.replaced!==false)throw Error('unknown');});
    } catch(error) {throw new Error('unknown',{cause:error});}
    requireCurrent(scope);
    if (stopped || generation !== operationGeneration) throw new Error("unknown");
    lastImportedOperation = task.operationId;
    const post = result.post_import;
    const attachedWarning = !!post && (post.has_agent_profiles === true || post.has_agent_skills === true);
    try { await dRun('finish_receipt',()=>call('finish',{operationId:task.operationId,receipt:true,attachedWarning:!!attachedWarning})); }
    catch {
        requireCurrent(scope);
        if (stopped || generation !== operationGeneration) throw new Error('unknown');
        status('角色已导入TT，砚藏回执未确认；请勿重复发送'); await refreshCharacters(); return;
    }
    requireCurrent(scope);
    if (stopped || generation !== operationGeneration) throw new Error('unknown');
    status(attachedWarning ? '角色已导入，附带资料请查看TT提示' : '已导入 TauriTavern');
    await refreshCharacters();
    }, {});
}
async function receiveObserved(task, scope) {
    if (task.businessStarted || attemptedImports.has(task.operationId) || receivingOperations.has(task.operationId)) return;
    if (!/^[a-f0-9]{32}$/.test(task.operationId) || !isCurrent(scope) || stopped) return;
    receivingOperations.add(task.operationId);
    const generation = operationGeneration;
    busy = true; updatePanel();
    try { await receive(task, scope, generation); }
    finally { receivingOperations.delete(task.operationId); if (isCurrent(scope)) { busy = false; updatePanel(); } }
}
async function send() {
    const task = await taskFor('from_tt');
    if (task.entryId) throw new Error('selected_batch');
    const context = window.SillyTavern?.getContext?.();
    const id = context?.characterId;
    const character = id !== undefined && id !== null && id !== '' ? context.characters?.[id] : null;
    if (!character?.avatar || context.groupId) throw new Error('select_character');
    const avatar = character.avatar;
    if (!window.confirm(`发送「${String(character.name || '当前角色').slice(0, 120)}」至砚藏预览？`)) return;
    await exportSelected(task, avatar);
    currentTask = null;
    status('已接收，请返回砚藏完成导入预览');
}

async function exportSelected(task, avatar) {
    return await dRun('export', async () => {
    const generation = operationGeneration;
    status('正在准备所选角色卡，请等待发送完成后返回砚藏');
    const response = await dRun('export_http',async()=>fetch('/api/characters/export', { method: 'POST', headers: await dRun('export_headers',requestHeaders),
        body: JSON.stringify({ avatar_url: avatar, format: 'png' }) }));
    dStep('export_http',()=>{if(!response.ok)throw Error('export_failed');});
    const bytes = new Uint8Array(await dRun('export_read',()=>response.arrayBuffer()));
    dStep('export_validate',()=>{if(bytes.length<8||bytes.length>MAX_CARD)throw Error('size_limit');if(![137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v))throw Error('export_failed');});
    const total = Math.ceil(bytes.length / CHUNK);
    for (let index = 0; index < total; index++) {
        if (stopped || generation !== operationGeneration) throw new Error('cancelled');
        const chunk = bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
        await call('put', { operationId: task.operationId, index, bytes: chunk.length, total: bytes.length,
            chunk: encode(chunk) });
        status(`正在发送 ${index + 1} / ${total}`);
    }
    if (generation !== operationGeneration) throw new Error('cancelled');
    return await call('finish', { operationId: task.operationId });

    }, {});
}
async function refreshCharacters() {
    return await dRun('refresh', async () => {
    try {
        await dRun('refresh',async()=>(await import('../../../../script.js')).getCharacters());
        refreshNeeded = false;
        panel.querySelector('[data-action="refresh"]').hidden = true;
    } catch {
        refreshNeeded = true;
        panel.querySelector('[data-action="refresh"]').hidden = false;
        status('已导入，角色列表刷新未完成；可仅刷新列表');
    }
    }, {});
}
function schedulePoll() {
    clearTimeout(pollTimer);
    if (connection && !stopped) pollTimer = setTimeout(poll, 1200);
}
async function thumbnail(id) {
    return await dRun('thumbnail', async () => {
    const scope = captureConnection();
    let encoded = '';
    const requestId = catalogRequest;
    const character = entries.get(id);
    if (character) try {
        const mod=await dRun('thumbnail_module',()=>import('../../../../script.js'));
        const image = new Image(); image.src = mod.getThumbnailUrl('avatar', character.avatar);
        await dRun('thumbnail_decode',()=>Promise.race([image.decode(),new Promise((_,reject)=>setTimeout(()=>reject(Error('timeout')),5000))]));
        const data=dStep('thumbnail_canvas',()=>{
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 128 / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg',0.75).split(',')[1];});
        if (data.length <= 87384) encoded = data;
    } catch { /* A thumbnail failure never changes card selection or reads a full PNG. */ }
    requireCurrent(scope);
    await call('thumbnail', { requestId, entryId: id, chunk: encoded });
    }, {});
}
async function catalogEntryId(key, avatar) {
    const input = new TextEncoder().encode('yancang/catalog/avatar/v1\0' + avatar);
    const digest = new Uint8Array(await crypto.subtle.sign('HMAC',key,input));
    return Array.from(digest.subarray(0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

async function readCatalogResponse() {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), CATALOG_FETCH_TIMEOUT_MS);
    try {
        const headers=await dRun('catalog_headers',requestHeaders);
        const response = await dRun('catalog_fetch', () => fetch('/api/characters/all', {
            method: 'POST', headers, body: '{}', signal: abort.signal,
        }));
        dStep('catalog_http',()=>{if(!response.ok)throw Error('catalog_failed');});
        const list = await dRun('catalog_parse', () => response.json());
        dStep('catalog_validate',()=>{if(!Array.isArray(list))throw Error('catalog_failed');});
        return list;
    } finally {
        clearTimeout(timeout);
    }
}

async function publishCatalog(request) {
    return await dRun('catalog', async () => {
    const scope = captureConnection();
    const key = catalogIdentityKey;
    await call('catalogStarted', { requestId: request });
    try {
        const list = await readCatalogResponse();
        requireCurrent(scope);
        const candidates = new Map();
        for (const value of list) {
            if (typeof value?.avatar !== 'string' || !value.avatar || candidates.has(value.avatar)) continue;
            if (candidates.size >= 100000) break;
            candidates.set(value.avatar, String(value.name || '角色卡').slice(0, 120));
        }
        const rows = [...candidates];
        const activeEntries = new Map();
        for (let offset = 0; offset < Math.max(1, rows.length); offset += CATALOG_PAGE_SIZE) {
            const page=await dRun('catalog_sign',()=>Promise.all(rows.slice(offset,offset+CATALOG_PAGE_SIZE).map(async([avatar,name])=>({
                id: await catalogEntryId(key, avatar), avatar, name,
            }))),{index:offset/CATALOG_PAGE_SIZE});
            requireCurrent(scope);
            for (const entry of page) activeEntries.set(entry.id, entry);
            const done = offset + CATALOG_PAGE_SIZE >= rows.length;
            if (done) entries = activeEntries;
            await dRun('catalog_page',()=>call('catalog', {
                requestId: request, index: offset / CATALOG_PAGE_SIZE,
                entries: page.map(({ id, name }) => ({ id, name })), done,
            }),{index:offset/CATALOG_PAGE_SIZE});
        }
        requireCurrent(scope);
        catalogRequest = request;
        status('角色列表已就绪，可返回砚藏选择');
    } catch (error) {
        if (!isCurrent(scope) || error?.message === 'cancelled') throw error;
        // A successful failure receipt retires the request even when the connection is still healthy.
        await call('catalogFailed', { requestId: request });
        requireCurrent(scope);
        status('角色列表读取中断，可返回砚藏重试');
    }
    }, {});
}
async function poll() {
    return await dRun('poll', async () => {
    if (polling || busy || !connection || stopped) { schedulePoll(); return; }
    polling = true;
    const scope = captureConnection();
    try {
        const info = await call('status', { catalogLoaded: catalogRequest }); requireCurrent(scope);
        if (info.catalogRequest) await publishCatalog(info.catalogRequest);
        requireCurrent(scope);
        const task = info.task;
        dEvent('task_visible', { kind: task?.direction || 'none', hasTask: !!task, businessStarted: task?.businessStarted === true, sameTask: !!task && diagnosticLastTask === task.operationId });
        if (task) diagnosticLastTask = task.operationId;
        currentTask = task || null; updatePanel();
        const pending = panel.querySelector('[data-pending]');
        if (task?.direction === 'to_tt') {
            pending.textContent = task.businessStarted ? '已发出导入请求，等待结果；请勿重复接收' : `待接收：${String(task.name || '角色卡').slice(0, 120)}`;
            lastDisplayedTask = task.operationId;
            await receiveObserved(task, scope);
            requireCurrent(scope);
        } else pending.textContent = '';
        if (task?.direction === 'from_tt' && task.entryId) {
            const selected = entries.get(task.entryId);
            if (!selected) await call('itemFailed', { operationId: task.operationId });
            else {
                try { const result = await exportSelected(task, selected.avatar); if (result.batchComplete) { currentTask = null; status('已读取，请返回砚藏完成导入预览'); } }
                catch (error) {
                    if (error?.message === 'export_failed' || error?.message === 'size_limit') await call('itemFailed', { operationId: task.operationId });
                    else throw error;
                }
            }
        }
        // Decoration must not hold the task polling loop or end a valid connection.
        if (!task && !thumbnailBusy && Array.isArray(info.thumbnails) && info.thumbnails.length) {
            thumbnailBusy = true;
            void thumbnail(info.thumbnails[0]).catch(() => {}).finally(() => { thumbnailBusy = false; });
        }
    } catch (error) {
        if (!isCurrent(scope)) return;
        const lost = error?.message === 'permission_or_connection' || !errors[error?.message];
        status(lost ? 'TT通信暂时中断，正在等待自动重连' : errors[error.message]);
        if (error?.message === 'cancelled') { currentTask = null; stopped = false; updatePanel(); }
        else if (error?.message === 'proxy_enabled') await disconnect();
        else { await disconnect(false); if (autoEnabled) reconnectTimer=setTimeout(pairAndroid,reconnectDelay); } // Never replay a business request.
    } finally { if (isCurrent(scope)) { polling = false; schedulePoll(); } }
    }, {});
}
window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { if (ready) schedulePoll(); else if (autoEnabled) void pairAndroid(); } });
const errors = {
    selected_batch: '角色已在砚藏选定，将按所选项目读取',
    rejected: '请求未被接受，请确认砚藏和配套扩展均已更新、本次连接仍有效',
    proxy_enabled: 'TT请求代理已开启，本次连接停止；请自行核对代理设置',
    no_task: '请先在砚藏发起对应的单卡发送或导入',
    select_character: '请先在TT正常选择一张角色卡', cancelled: '已取消传输',
    unknown: '上次发送结果未确认，不会自动重发；可主动开始新操作',
    permission_or_connection: 'TT通信暂时中断，正在等待自动重连',
    invalid_response: '联动响应无法识别，连接已结束；请更新两端后重试',
    size_limit: '角色卡超过本次传输上限', export_failed: 'TT未能导出该角色卡',
    host_unavailable: '需要官方 TauriTavern 2.3.0 的联动能力',
};
panel.addEventListener('click', async event => {
    return await dRun('action',async()=>{
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    if (action === 'enable') { autoEnabled=true; const module=await settingsModule(); module.extension_settings[ENABLED_KEY]=true; await dRun('settings_save',async()=>(await import('../../../../script.js')).saveSettingsDebounced()); await pairAndroid(); return; }
    if (action === 'disconnect') {
        autoEnabled=false; const module=await settingsModule(); module.extension_settings[ENABLED_KEY]=false; await dRun('settings_save',async()=>(await import('../../../../script.js')).saveSettingsDebounced());
        const ending = disconnect(); const generation = connectionGeneration;
        status('已断开TT连接，正在通知砚藏…');
        const ended = await ending;
        if (generation === connectionGeneration) status('已关闭连接，配对已保留');
        return;
    }
    if (action === 'cancel') {
        const scope = captureConnection();
        operationGeneration++;
        stopped = true;
        try {
            const task = (await dRun('cancel_action',()=>call('status'))).task;
            requireCurrent(scope);
            if(task)await dRun('cancel_action',()=>call('cancel',{operationId:task.operationId}));
            requireCurrent(scope);
            currentTask = null;
            status(task?.businessStarted ? '上次发送结果未确认，不会自动重发；可主动开始新操作' : '本次操作已取消，原连接仍有效');
        } catch { if (isCurrent(scope)) status('取消结果未确认，不会自动重发；可返回砚藏开始新操作'); }
        finally { if (isCurrent(scope)) { stopped = false; updatePanel(); schedulePoll(); } }
        return;
    }
    if (busy || polling) { dEvent('busy_guard'); status(connecting ? '正在连接砚藏…' : '正在处理本次任务，请稍候'); return; }
    const actionToken = ++actionGeneration;
    busy = true; stopped = false; updatePanel();
    try { if (action === 'send') await send(); else if (action === 'refresh') await refreshCharacters(); }
    catch (error) {
        if (actionToken !== actionGeneration || error?.message === 'stale_connection') return;
        status(errors[error?.message] || '连接或传输未完成，请检查连接与权限后重试');
        if (error?.message === 'proxy_enabled') await disconnect(ready, false);
    } finally { if (actionToken === actionGeneration) { busy = false; currentTask = null; updatePanel(); schedulePoll(); } }
    });
});
jQuery(async () => {
    const container = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!container) return;
    container.append(panel);
    try { diagnostic = (await import('./diagnostic.js')).attachDiagnostic(panel); } catch { /* Diagnostic failure must not alter business. */ }
    return await dRun('startup',async()=>{
    startupCleanup = (async () => {
        try { await forgetRegistration((await settingsModule()).extension_settings[STORAGE_KEY]); } catch { /* No data/secret diagnostics. */ }
    })();
    await startupCleanup;
    autoEnabled=(await settingsModule()).extension_settings[ENABLED_KEY]!==false;
    if(autoEnabled) await pairAndroid(); else status("已关闭连接");
    });
});
window.addEventListener('pagehide', () => { void disconnect(); });
