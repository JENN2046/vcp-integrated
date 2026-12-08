const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
const {createLibrary}=require('../modules/scholar/library');
for(const kind of ['tei','html']) test(`${kind}: reviewed translation survives reopen and refresh`,async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'scholar-review-')); t.after(()=>fs.rm(root,{recursive:true,force:true}));
 let calls=0; const options={root,provider:{download:async()=>Buffer.from(kind==='tei'?'<TEI><text><body><p>First paragraph.</p><p>Second paragraph.</p></body></text></TEI>':'<article><p>First paragraph.</p><p>Second paragraph.</p></article>')}, translate:async()=>({text:`机器译文${++calls}`})};
 let lib=createLibrary(options); const {id}=lib.saveRecords([{id:'1111.11111',source:kind==='tei'?'openalex':'arxiv',arxiv:kind==='html'?'1111.11111v1':'',xml:true,title:'Paper',date:'',authors:[],abstract:'',tags:[]}]);
 const {artifact}=await lib.download({id}); assert.equal(artifact.kind,kind); const scope={id,kind,hash:artifact.hash};const {blocks}=await lib.translationView(scope); const params={...scope,blockId:blocks[0].id};
 const initial=await lib.translateBlock(params); await lib.translateBlock({...params,before:initial.text,revision:'人工校订'},false);
 lib=createLibrary(options);const restored=await lib.translationView(scope);assert.equal(restored.cached[params.blockId].revision,'人工校订');assert.equal(calls,1);assert.equal(restored.blocks[0].text,'First paragraph.');
 await assert.rejects(lib.translateBlock({...params,before:initial.text,revision:'过期修改'},false)); const refreshed=await lib.translateBlock({...params,refresh:true});assert.equal(refreshed.revision,'人工校订');assert.equal(refreshed.text,'机器译文2');
});
test('inline MathML uses protected slots and restores renderable TeX delimiters', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scholar-inline-math-'));
    t.after(() => fs.rm(root, {recursive:true,force:true}));
    let corrupt = false;
    const lib = createLibrary({
        root,
        provider:{download:async()=>Buffer.from('<article><p>Assume <math><semantics><mi>x</mi><annotation encoding="application/x-tex">x+1</annotation></semantics></math> is positive.</p><p>A second fixture paragraph provides structured document context.</p></article>')},
        translate: async ({text}) => {
            assert.match(text, /KEEP_[a-f0-9]+_0_END/);
            assert.ok(!text.includes('x+1'));
            return {text: corrupt ? '损坏的译文' : text.replace('Assume', '设')};
        },
    });
    const {id} = lib.saveRecords([{id:'1111.11111', source:'arxiv', arxiv:'1111.11111v1', title:'Paper', date:'', authors:[], abstract:'', tags:[]}]);
    const {artifact} = await lib.download({id});
    const scope = {id,kind:artifact.kind,hash:artifact.hash};
    const {blocks} = await lib.translationView(scope);
    const request = { ...scope, blockId:blocks[0].id };
    assert.match((await lib.translateBlock(request)).text, /\$x\+1\$/);
    corrupt = true;
    await assert.rejects(lib.translateBlock({...request,refresh:true}), /占位符/);
    assert.match((await lib.translateBlock(request,false)).text, /\$x\+1\$/);
});
