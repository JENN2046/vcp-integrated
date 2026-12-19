<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { requestWithUi } from '@/api/requestWithUi'
import { readRoleInventory, classifyRoleRead, type RoleAssociation } from './roleInventory'

const props = defineProps<{
  state: { query:string; selected:string|null; directFromOverview:boolean; missingOnly:boolean; drafts:Map<string,{content:string; version:string; previous:string}>; notices:Map<string,string> }
  open: (key:string)=>void
  back: ()=>void
  clearMissing: ()=>void
}>()
const opts={ showLoader:false, suppressErrorMessage:true }
// URL selectors are digests of the mapping identity. Fetch names only from a verified row.
const copyMode = document.documentElement.dataset.agentCopy==='on' && location.hostname==='127.0.0.1'
const Segmenter = (Intl as typeof Intl & { Segmenter?: new (locales?: string, options?: { granularity: 'grapheme' }) => { segment(value: string): Iterable<{ segment: string }> } }).Segmenter
const segmenter = Segmenter ? new Segmenter(undefined,{granularity:'grapheme'}) : null
const tones=['iris','lake','peach','fern','slate','rose'] as const
function avatarFor(name:string){
  const trimmed=name.trim()
  const words=trimmed.split(/\s+/)
  const first=segmenter?segmenter.segment(trimmed)[Symbol.iterator]().next().value?.segment:Array.from(trimmed)[0]
  const mark=words.length>1&&words.slice(0,2).every(word=>/^[a-z]/i.test(word))
    ?words.slice(0,2).map(word=>word[0].toUpperCase()).join('')
    :first?.toUpperCase()||'·'
  const tone=tones[Array.from(trimmed).reduce((a,c)=>(a*31+(c.codePointAt(0)||0))>>>0,0)%tones.length]
  return {mark,tone}
}
const rows=ref<(RoleAssociation & { avatar:ReturnType<typeof avatarFor> })[]>([])
const phase=ref<'pending'|'ready'|'error'|'forbidden'|'uncollected'>('pending')
const reading=ref<'idle'|'pending'|'ready'|'error'|'forbidden'|'uncollected'>('idle')
const body=ref('')
const bodyVersion=ref('')
const saving=ref(false)
const draft=computed(()=>selected.value && props.state.drafts.get(selected.value.file))
const notice=computed(()=>selected.value && props.state.notices.get(selected.value.file))
const bytes=(value:string)=>new TextEncoder().encode(value).length
const assetURL=(file:string)=>'/admin_api/agents/'+encodeURIComponent(file)
function edit(){
  const row=selected.value
  if(!copyMode||!row?.found||reading.value!=='ready'||!bodyVersion.value||draft.value)return
  props.state.notices.delete(row.file)
  props.state.drafts.set(row.file,{content:body.value,previous:body.value,version:bodyVersion.value})
  focus('roleEditText')
}
function discard(){
  const row=selected.value
  if(!row||saving.value)return
  props.state.drafts.delete(row.file);props.state.notices.delete(row.file)
  focus('roleEdit')
}
function updateDraft(value:string){
  const row=selected.value
  if(!row||!draft.value||saving.value)return
  draft.value.content=value
  props.state.notices.delete(row.file)
}
async function save(){
  const row=selected.value
  const value=draft.value
  if(!copyMode||!row?.found||!value||value.content===value.previous||!value.version||bytes(value.content)>131072||saving.value)return
  const {file}=row
  const offered=value.content
  const revision=version
  saving.value=true
  props.state.notices.set(file,'正在保存到隔离副本…')
  try{
    const reply=await fetch(assetURL(file),{
      method:'POST',
      headers:{'Content-Type':'application/json','If-Match':value.version},
      body:JSON.stringify({content:offered})
    })
    if(reply.status===412){props.state.notices.set(file,'副本已在别处更新。请先复制草稿，再取消编辑并重新核对；没有覆盖。');return}
    if(!reply.ok)throw Error('copy save failed')
    const gotVersion=reply.headers.get('ETag')
    const got=await reply.json()
    if(got.content!==offered||!/^"[a-f0-9]{64}"$/.test(gotVersion||''))throw Error('no save receipt')
    props.state.drafts.delete(file)
    props.state.notices.set(file,'已保存到隔离副本。正式配置未变。')
    if(revision===version&&selected.value?.file===file){
      body.value=got.content;bodyVersion.value=gotVersion!;focus('roleEdit')
    }
  } catch {
    props.state.notices.set(file,'未收到保存回执。草稿仍在，可以重新核对副本；不会自动重试。')
  } finally {saving.value=false}
}
let version=0
const selected=computed(()=>rows.value.find(row=>row.key===props.state.selected))
const filtered = computed(() => {
  const query=props.state.query.trim().toLowerCase()
  return rows.value.filter(row => (!props.state.missingOnly || !row.found) && row.name.toLowerCase().includes(query))
})
const focus=async(id:string)=>{await nextTick();const node=document.getElementById(id);node?.focus({preventScroll:true});if(id.startsWith('role-'))node?.scrollIntoView({block:'nearest',inline:'nearest'})}
let activeRoster: AbortController | undefined
async function readBody(){
  const revision=++version
  body.value='';bodyVersion.value='';reading.value='idle'
  const row=selected.value
  if(!row?.found||phase.value!=='ready')return
  reading.value='pending'
  try{
    let content:string
    let etag=''
    if(copyMode){
      const reply=await fetch(assetURL(row.file),{redirect:'error',cache:'no-store'})
      if(!reply.ok){
        if(revision===version)reading.value=reply.status===401||reply.status===403?'forbidden':reply.status===501?'uncollected':'error'
        return
      }
      etag=reply.headers.get('ETag')||''
      const dto=await reply.json()
      if(!/^"[a-f0-9]{64}"$/.test(etag)||typeof dto.content!=='string')throw Error('invalid copy')
      content=dto.content
    }else{
      const dto=await requestWithUi<{content?:unknown}>({url:assetURL(row.file)},opts)
      if(typeof dto.content!=='string')throw Error('invalid role body')
      content=dto.content
    }
    if(revision!==version)return
    if(typeof content!=='string')throw Error('Invalid file')
    bodyVersion.value=etag;body.value=content;reading.value='ready'
  }catch(error){if(revision===version)reading.value=classifyRoleRead(error)}
}
async function read(){
  activeRoster?.abort()
  const controller = new AbortController()
  activeRoster = controller
  const revision=++version
  phase.value='pending';rows.value=[];body.value='';reading.value='idle'
  try{
    const entries = await readRoleInventory(controller.signal)
    if(revision!==version||controller.signal.aborted)return
    rows.value=entries.map(row=>({...row,avatar:avatarFor(row.name)}))
    phase.value='ready'
    if(props.state.selected) await focus('roleTitle')
    await readBody()
  }catch(error){if(revision===version&&!controller.signal.aborted)phase.value=classifyRoleRead(error)}
}
watch(()=>props.state.selected,(key,previous)=>{
  if(phase.value!=='ready')return
  void readBody()
  void focus(key?'roleTitle':filtered.value.some(row=>row.key===previous)?'role-'+previous:'roleQuery')
})
onMounted(read)
onUnmounted(()=>{++version;activeRoster?.abort()})
</script>

<template>
  <section class="agent-flow" aria-label="角色与关联文件">
    <button type="button" class="btn plain" id="roleBack" @click="back()"><span class="mi" aria-hidden="true">chevron_left</span>{{state.selected&&!state.directFromOverview?'返回 Agent 管理':'返回后台概览'}}</button>
    <header class="page-header" :class="{'role-detail-heading':selected}">
      <span v-if="selected" class="role-avatar" :data-tone="selected.avatar.tone" aria-hidden="true">{{selected.avatar.mark}}</span>
      <div>
        <h1 id="roleTitle" tabindex="-1">{{state.selected ? selected?.name || '角色详情' : 'Agent 管理'}}</h1>
        <p v-if="!state.selected">选择一位 Agent 查看角色文件。</p>
        <p v-else-if="copyMode" class="role-local"><span class="mi" aria-hidden="true">lock</span>本地隔离副本，不影响正式配置</p>
      </div>
    </header>
    <p v-if="copyMode&&!state.selected" class="copy-note"><span class="mi" aria-hidden="true">info</span>这里是 Agent 配置的副本，保存不影响正式配置。</p>
    <div class="role-progress" role="status" :data-state="phase" id="roleProgress">
      <template v-if="phase==='pending'">正在读取角色映射和文件清单…</template>
      <template v-else-if="phase==='error'">这次没读到完整的映射和文件清单，暂时无法判断关联状态。</template>
      <template v-else-if="phase==='uncollected'">未接入角色清单，不能判断是否存在角色。</template>
      <template v-else-if="phase==='forbidden'">当前身份没有权限读取角色清单。</template>
    </div>
    <template v-if="!state.selected">
      <div v-if="state.missingOnly" class="role-filter-badge">
        <span>仅看待核对角色</span><button type="button" class="btn plain" @click="clearMissing">查看全部角色</button>
      </div>
      <label class="search"><span class="mi" aria-hidden="true">search</span>
        <span class="screenreader">搜索 Agent</span>
        <input type="search" id="roleQuery" placeholder="搜索 Agent" :value="state.query" @input="state.query=($event.target as HTMLInputElement).value" autocomplete="off">
      </label>
      <template v-if="phase==='ready'">
        <div class="roster-count" role="status"><span>角色</span><span>{{state.query.trim()||state.missingOnly?filtered.length+' / '+rows.length:rows.length+' 位'}}</span></div>
        <ul class="role-grid" v-if="filtered.length" aria-label="选择 Agent">
          <li v-for="row in filtered" :key="row.name">
            <button type="button" class="role-tile" :id="'role-'+row.key" :data-role="row.key" :title="row.name" @click="open(row.key)">
              <span class="role-avatar" :data-tone="row.avatar.tone" aria-hidden="true">{{row.avatar.mark}}</span>
              <span class="role-label">{{row.name}}</span>
            </button>
          </li>
        </ul>
        <p v-else class="no-role">{{rows.length?'没有匹配的 Agent。':'未发现角色映射。'}}</p>
      </template>
    </template>
    <section v-else-if="phase==='ready'" class="role-content" aria-labelledby="roleFile">
      <header class="role-doc-head">
        <div>
          <h2 id="roleFile">角色文件</h2>
          <p v-if="selected" class="role-file-name" id="roleFileName">{{selected.file}}</p>
        </div>
        <div v-if="copyMode && selected?.found && reading==='ready'" class="copy-buttons">
          <template v-if="draft">
            <button class="btn plain" type="button" id="roleCancel" :disabled="saving" @click="discard">取消</button>
            <button class="btn blue" type="button" id="roleSave" :disabled="saving||draft.content===draft.previous||bytes(draft.content)>131072" @click="save">保存副本</button>
          </template>
          <button v-else class="btn blue" type="button" id="roleEdit" @click="edit">编辑副本</button>
        </div>
      </header>
      <p v-if="notice" id="roleSaveNotice" role="status">{{notice}}</p>
      <div class="role-doc-body">
        <div role="status" id="roleBody" :data-state="reading">
          <p v-if="!selected">没有找到这条映射，请返回角色列表。</p>
          <p v-else-if="!selected.found">映射存在，但文件清单中没有 {{selected.file}}。未读取正文。</p>
          <p v-else-if="reading==='pending'">正在读取文件内容…</p>
          <p v-else-if="reading==='error'">文件在清单中，但这次没读到正文。可以重新核对。</p>
          <p v-else-if="reading==='forbidden'">文件在清单中，但当前身份没有权限读取正文。</p>
          <p v-else-if="reading==='uncollected'">未接入正文来源，不代表文件为空。</p>
          <p v-else-if="reading==='ready'&&!draft">{{body || '文件为空。'}}</p>
        </div>
        <div v-if="copyMode && selected?.found && reading==='ready' && draft" class="copy-editor">
          <label class="screenreader" for="roleEditText">角色文件正文</label>
          <textarea id="roleEditText" :value="draft.content" :disabled="saving" @input="updateDraft(($event.target as HTMLTextAreaElement).value)" spellcheck="false" rows="11"></textarea>
          <p v-if="bytes(draft.content)>131072" class="copy-limit">正文超过 128 KB，无法保存。</p>
        </div>
      </div>
    </section>
    <footer class="role-footer"><span v-if="!state.selected || !copyMode">{{copyMode?'来源：本地隔离副本':'来源：隔离后台 · 合成角色'}}</span>
      <button class="btn" type="button" id="roleRefresh" :disabled="phase==='pending'||reading==='pending'||saving" @click="read"><span class="mi" aria-hidden="true">refresh</span>重新核对</button>
    </footer>
  </section>
</template>

<style scoped>
.agent-flow { margin: 0 auto; max-width: 820px; color: var(--primary-text); display: grid; gap: 13px; }
.agent-flow .mi { font-family: "Material Symbols Outlined"; font-weight: normal; font-style: normal; font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none; white-space: nowrap; font-feature-settings: "liga"; -webkit-font-smoothing: antialiased; }
.agent-flow .btn { display: inline-flex; gap: 6px; align-items: center; justify-content: center; min-height: 36px; padding: 6px 12px; border-radius: 10px; border: 1px solid var(--border-color); background: var(--secondary-bg); color: var(--primary-text); cursor: pointer; font: inherit; justify-self: start; }
.agent-flow .btn.blue { color: white; background: #1564be; border-color: #1564be; }
.agent-flow .btn:disabled { cursor: default; opacity: .5; }
.agent-flow .btn:focus-visible, .role-tile:focus-visible, .search input:focus-visible, .copy-editor textarea:focus-visible { outline: 2px solid currentColor; outline-offset: 3px; }
.agent-flow .page-header { display: flex; gap: 16px; align-items: center; min-width: 0; }
.agent-flow .page-header h1 { margin: 0; font-size: clamp(1.5rem,3.3vw,2.05rem); overflow-wrap: anywhere; }
.agent-flow .page-header p, .copy-note, .role-file-name { color: var(--secondary-text); margin: 4px 0; line-height: 1.6; overflow-wrap: anywhere; }
.role-local, .copy-note { display: flex; align-items: center; gap: 5px; }
.role-progress:empty { display: none; }
.search { display: flex; align-items: center; gap: 9px; max-width: none; border: 1px solid var(--border-color); border-radius: 10px; min-height: 38px; padding: 0 11px; }
.search input { width: 100%; min-width: 0; color: var(--primary-text); border: 0; background: transparent; font: inherit; padding: 7px 0; }
.roster-count { display: flex; justify-content: space-between; color: var(--secondary-text); }
/* Keep the R10 rounded-square tile and four/two-column grid geometry. */
.role-filter-badge { display:flex; justify-content:space-between; align-items:center; gap:8px; color:var(--secondary-text); }
.role-grid { list-style:none; margin:0; padding:15px; display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:9px;
  border:1px solid var(--border-color); border-radius:23px; background:var(--secondary-bg); }
html[data-theme="light"] .role-grid { background:#fff; border-color:#e2e6ed; }
.role-grid li, .role-tile { min-width:0; }
.role-tile { display:grid; justify-items:center; align-content:center; gap:10px; width:100%; min-height:134px;
  border:1px solid transparent; border-radius:17px; padding:12px 7px; color:var(--primary-text); background:transparent; cursor:pointer; }
.role-tile:hover { background:color-mix(in srgb,var(--primary-text) 5%,transparent); border-color:var(--border-color); }
.role-tile:focus-visible { outline:2px solid var(--button-bg); outline-offset:-2px; }
.role-avatar { --a:#eff2ff;--b:#dce3fc;--mark:#263c77; position:relative; overflow:hidden;
  display:grid; place-items:center; flex:0 0 auto; width:70px; height:70px; border-radius:20px;
  background:linear-gradient(155deg,var(--a),var(--b)); color:var(--mark); border:1px solid rgb(0 0 0 / 4%); box-shadow:0 2px 5px #273a5010;
  font-weight:700; font-size:1.72rem; }
.role-avatar::after { content:""; position:absolute; pointer-events:none; inset:54% -36% -48% 20%; border:1px solid #fff9; border-radius:50%; transform:rotate(-23deg); }
.role-avatar[data-tone="lake"] { --a:#eef5ff;--b:#d7e7fb;--mark:#2b5291; }
.role-avatar[data-tone="peach"] { --a:#fff5e8;--b:#fae1c9;--mark:#86491e; }
.role-avatar[data-tone="fern"] { --a:#eaf8f3;--b:#d1eadf;--mark:#245f4c; }
.role-avatar[data-tone="slate"] { --a:#edf1f9;--b:#dbe2f0;--mark:#3c506a; }
.role-avatar[data-tone="rose"] { --a:#fff1f4;--b:#f5dce5;--mark:#803f59; }
.role-detail-heading .role-avatar { width:56px; height:56px; border-radius:17px; font-size:1.42rem; }
.role-label { overflow:hidden; max-width:100%; white-space:nowrap; text-overflow:ellipsis; font-size:.92rem; font-weight:660; }
@media(max-width:760px){.role-grid{grid-template-columns:repeat(3,minmax(0,1fr));}}
@media(max-width:475px){.role-grid{grid-template-columns:repeat(2,minmax(0,1fr));padding:10px;gap:4px;} .role-tile{min-height:120px;}.role-avatar{width:63px;height:63px;border-radius:18px;}}
.role-content { border: 1px solid var(--border-color); border-radius: 21px; padding: clamp(16px, 3vw, 25px); min-width: 0; background: var(--secondary-bg); }
.role-doc-head, .copy-buttons, .role-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.role-doc-head h2 { margin: 0; font-size: 1.06rem; }
.role-doc-body { margin-top: 9px; padding-top: 9px; border-top: 1px solid var(--border-color); }
#roleBody, #roleSaveNotice { overflow-wrap: anywhere; white-space: pre-wrap; line-height: 1.65; }
.role-footer, .copy-limit { color: var(--secondary-text); }
.copy-editor textarea { width: 100%; color: var(--primary-text); background: var(--secondary-bg); border: 1px solid var(--border-color); border-radius: 8px; font: inherit; resize: vertical; padding: 10px; box-sizing: border-box; line-height: 1.6; }
.screenreader { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; white-space: nowrap; }
</style>
