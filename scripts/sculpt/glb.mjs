import {Document,NodeIO} from '@gltf-transform/core';import {quantize,reorder,prune,weld} from '@gltf-transform/functions';import {KHRMeshQuantization} from '@gltf-transform/extensions';import {MeshoptEncoder} from 'meshoptimizer';import fs from 'fs';
await MeshoptEncoder.ready;
const mats={bull:{body:[.004,.42,.12,.35,.5],horn:[.9,.79,.58,.08,.36],dark:[.003,.004,.005,.2,.2],eye:[1,.55,.08,0,.3]},bear:{tongue:[.55,.09,.10,0,.45],body:[.62,.026,.036,.35,.52],horn:[.9,.79,.58,.08,.36],dark:[.03,.004,.006,.1,.3],eye:[1,.62,.10,0,.3]}};
const io=new NodeIO().registerExtensions([KHRMeshQuantization]);
for(const n of ['bull','bear']){const d=JSON.parse(fs.readFileSync(n+'.json'));const doc=new Document();doc.getRoot().getAsset().copyright='Own work for MSE Invest';const buf=doc.createBuffer();const scene=doc.createScene(n);
 const by={},skin=doc.createSkin(n);const inv=[];
 for(const [name,par,at] of d.bones){const pp=par?d.bones.find(b=>b[0]===par)[2]:[0,0,0];const nd=doc.createNode(name).setTranslation(at.map((x,i)=>x-pp[i]));by[name]=nd;skin.addJoint(nd);if(par)by[par].addChild(nd);inv.push(1,0,0,0,0,1,0,0,0,0,1,0,-at[0],-at[1],-at[2],1)}
 skin.setSkeleton(by.root).setInverseBindMatrices(doc.createAccessor().setType('MAT4').setArray(new Float32Array(inv)).setBuffer(buf));
 const holder=doc.createNode(n);holder.addChild(by.root);scene.addChild(holder);
 const mesh=doc.createMesh(n);
 for(const k in d.parts){const q=d.parts[k],m=mats[n][k];const acc=(t,a)=>doc.createAccessor().setType(t).setArray(a).setBuffer(buf);
  const w=new Uint8Array(q.w.length);for(let i=0;i<q.w.length;i+=4){let s=0;for(let j=0;j<4;j++){w[i+j]=Math.round(q.w[i+j]*255);s+=w[i+j]}w[i]+=255-s}
  mesh.addPrimitive(doc.createPrimitive().setAttribute('POSITION',acc('VEC3',new Float32Array(q.p))).setAttribute('NORMAL',acc('VEC3',new Float32Array(q.n))).setAttribute('COLOR_0',acc('VEC3',Uint8Array.from(q.a.flatMap(x=>{const c=Math.round(255*(.16+.84*x**1.25));return [c,c,c]}))).setNormalized(true)).setAttribute('JOINTS_0',acc('VEC4',new Uint8Array(q.j))).setAttribute('WEIGHTS_0',acc('VEC4',w).setNormalized(true)).setIndices(acc('SCALAR',new Uint16Array(q.i))).setMaterial(doc.createMaterial(k).setBaseColorFactor([m[0],m[1],m[2],1]).setEmissiveFactor(k==='eye'?[1,.42,.04]:[0,0,0]).setMetallicFactor(m[3]).setRoughnessFactor(m[4])))}
 holder.addChild(doc.createNode(n+'-mesh').setMesh(mesh).setSkin(skin));
 await doc.transform(weld(),reorder({encoder:MeshoptEncoder}),quantize({quantizePosition:12,quantizeNormal:8}),prune({keepLeaves:true}));
 await io.write(n+'.glb',doc)}
