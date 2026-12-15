// Real process restarts with file-backed browser/settings mocks. Native chat metadata is deliberately lost.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const self = fileURLToPath(import.meta.url);
if (!process.argv[2]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esa-reload-'));
    try {
        for (const stage of ['write','reload','again','server-mirror','missing-settings','isolation','silent-drop','blocked-storage']) {
            const p = spawnSync(process.execPath, [self, stage, dir], { encoding:'utf8' });
            process.stdout.write(p.stdout || ''); process.stderr.write(p.stderr || '');
            assert.equal(p.status, 0, stage);
        }
        console.log('8 restart/persistence scenarios passed');
    } finally { fs.rmSync(dir, {recursive:true,force:true}); }
    process.exit(0);
}
const [, , stage, dir] = process.argv;
const file = n => path.join(dir,n+'.json');
const read = (n, fallback={}) => fs.existsSync(file(n)) ? JSON.parse(fs.readFileSync(file(n),'utf8')) : fallback;
const write = (n,obj) => fs.writeFileSync(file(n),JSON.stringify(obj));
let local = read('local');
globalThis.localStorage = {
    get length(){return Object.keys(local).length;}, key(i){return Object.keys(local)[i]??null;},
    getItem(k){return local[k]??null;}, setItem(k,v){local[k]=String(v);write('local',local);},
};
const settings = stage === 'missing-settings' ? {} : read('settings');
let id = 'Essentia - saved chat';
const ctx = {
    chatMetadata: {integrity:'same-server-chat-uuid'},
    chat:[{name:'Narrator',is_user:false,mes:'opening'},{name:'Dragon',is_user:true,mes:'I leave.'},{name:'Narrator',is_user:false,mes:'The road opens.'}],
    characterId:0, characters:[{name:'Essentia',avatar:'Essentia V3.png',chat:id}], groupId:null,
    getCurrentChatId:()=>id, extensionSettings:settings, saveSettingsDebounced(){write('settings',settings);},
    // Model and normal ST save functions run, but the server never writes the ESA metadata.
    saveMetadata:async()=>{throw new Error('simulated server metadata write failure');},
    getRequestHeaders:()=>({}), mainApi:'openai', setExtensionPrompt(){},
    generateRaw:async()=>JSON.stringify({schema_version:1,no_change:false,changes_summary:'Progress',current_situation:'Reached the city.',arc_updates:[{arc_id:'first',status:'',immediate_objective:'Meet the merchant',summary:'',add_completed_beats:[],evidence:[2]}],thread_updates:[],character_arc_updates:[],heroine_updates:[],progression_update:{rank:'',summary:'',add_abilities:[],add_milestones:[],evidence:[]},faction_updates:[],continuity_updates:[]}),
};
globalThis.SillyTavern={getContext:()=>ctx};
globalThis.toastr={error(){},warning(){},success(){},info(){}};
const S=await import('../src/store.js'); const A=await import('../src/actions.js'); const R=await import('../src/reconcile.js'); const {EXT_ID}=await import('../src/constants.js');
const {getSettings}=await import('../src/ctx.js');
if (stage==='write') {
    assert.equal(S.getMeta(),null);
    await S.initMeta();
    await A.editSeriesBible({title:'Essentia',series_objective:'Build independence.'});
    await A.addArc({title:'Foothold',status:'active',immediate_objective:'Enter city'},{makeMain:true});
    await S.mutateState('Set ID','manual',s=>{s.arcs[0].id='first';s.main_arc_id='first';});
    await S.setConfig({interval:7,autoReconcile:false});
    assert.match(S.getPersistenceStatus().text,/Saved to browser recovery/);
    assert.equal(S.getMeta().config.interval,7);
} else if(stage==='reload') {
    assert.equal(ctx.chatMetadata[EXT_ID],undefined);
    assert.equal(S.getState().arcs[0].title,'Foothold');
    assert.equal(S.getState().series_bible.series_objective,'Build independence.');
    assert.equal(S.getMeta().config.interval,7); assert.equal(S.getMeta().config.autoReconcile,false);
    assert.ok(S.getMeta().snapshots.length>=3);
    getSettings().reconcileMethod='raw';
    assert.equal((await R.runReconcile({manual:true})).status,'ok');
    assert.equal(S.getState().arcs[0].immediate_objective,'Meet the merchant');
    assert.equal(S.getState().covered.index,2);
} else if(stage==='again') {
    assert.equal(S.getState().arcs[0].immediate_objective,'Meet the merchant');
    assert.equal(S.getState().covered.index,2);
    assert.equal(S.getMeta().last_result.status,'ok');
    assert.equal(S.getMeta().config.interval,7);
    // Replace the metadata object mid-session; latest journal must restore it again.
    ctx.chatMetadata={integrity:'same-server-chat-uuid'};
    assert.equal(S.getState().arcs[0].immediate_objective,'Meet the merchant');
    await A.setCurrentSituation('Manual update survives too.');
} else if(stage==='server-mirror') {
    // Simulate a different browser with the user's server settings but no local journal.
    delete globalThis.localStorage;
    assert.equal(S.getState().current_situation,'Manual update survives too.');
    assert.equal(S.getMeta().config.interval,7);
} else if(stage==='missing-settings') {
    // Exact UUID and chat path allow journal recovery even when settings save was lost.
    assert.equal(S.getState().current_situation,'Manual update survives too.');
} else if(stage==='isolation') {
    const original=ctx.chatMetadata;
    assert.equal(S.getState().current_situation,'Manual update survives too.');
    id='new branch';ctx.chatMetadata={integrity:'new-branch',main_chat:'Essentia - saved chat'};
    assert.equal(S.getMeta(),null);
    id='Essentia - saved chat';ctx.characters[0].avatar='Other.png';ctx.chatMetadata={integrity:'other-char'};
    assert.equal(S.getMeta(),null);
    ctx.characters[0].avatar='Essentia V3.png';ctx.chatMetadata=original;
    assert.equal(S.getState().current_situation,'Manual update survives too.');
    // No recovery across a different account namespace.
    const mirror=settings.essentia_story_architecture_recovery_v1;
    settings.essentia_story_architecture_recovery_v1={namespace:'other-account',entries:{}};
    ctx.chatMetadata={integrity:'other-account-chat'};
    assert.equal(S.getMeta(),null);
    settings.essentia_story_architecture_recovery_v1=mirror;
} else if(stage==='silent-drop') {
    // Native save reports success, but server returns an empty chat metadata header.
    // Model the precise symptom of v1.0.3/v1.0.5, without throwing from saveMetadata.
    id='silent drop chat';ctx.chatMetadata={integrity:'silent-drop'};
    ctx.saveMetadata=async()=>{};
    ctx.saveChatConditional=async()=>{};
    globalThis.fetch=async()=>({ok:true,json:async()=>[{chat_metadata:{integrity:'silent-drop'}}]});
    await S.initMeta();
    await A.editSeriesBible({series_objective:'Saved despite a silent server drop.'});
    assert.match(S.getPersistenceStatus().text,/server chat header not verified/);
    ctx.chatMetadata={integrity:'silent-drop'};
    assert.equal(S.getState().series_bible.series_objective,'Saved despite a silent server drop.');
} else if(stage==='blocked-storage') {
    id='storage blocked';ctx.chatMetadata={integrity:'blocked'};
    globalThis.localStorage.setItem=()=>{throw new Error('quota exceeded');};
    await assert.rejects(()=>S.initMeta(),/neither server nor browser storage/);
    assert.match(S.getPersistenceStatus().text,/SAVE NOT VERIFIED/);
}
console.log('  ok '+stage);
