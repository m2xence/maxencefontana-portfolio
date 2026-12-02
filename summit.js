const Summit = (() => {
  const N=1681, LAST=N-1, WIDTH=4200, TEX=4096, DATUM=3000;
  function unpackHeights(bytes){
    const height=new Uint16Array(N*N);
    let offset=0,index=0;
    for(let row=0;row<N;row++){
      let value=bytes[offset++]|(bytes[offset++]<<8);
      height[index++]=value;
      for(let col=1;col<N;col++){
        let word=bytes[offset++],bits=7,delta=word&127;
        while(word&128){word=bytes[offset++];delta|=(word&127)<<bits;bits+=7;}
        value+=(delta>>>1)^-(delta&1);height[index++]=value;
      }
    }
    if(offset!==bytes.length)throw Error('Invalid elevation payload');
    return height;
  }
  const initial={yaw:2.5,pitch:.24,zoom:1,panX:0,panY:0};
  const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
  function camera(w,h,state,cssWidth=w) {
    const scale=state.zoom*Math.min(w/(cssWidth<650?3860:4340),h/2010);
    return {w,h,scale,ox:w*(.5+(state.panX||0)),oy:h*(.48+(state.panY||0)),cos:Math.cos(state.yaw),sin:Math.sin(state.yaw),
      sp:Math.sin(state.pitch),cp:Math.cos(state.pitch)};
  }
  function project(cam,u,v,height) {
    const x=(u-.5)*WIDTH,z=(v-.5)*WIDTH,y=height-DATUM;
    const front=x*cam.sin+z*cam.cos;
    return [cam.ox+(x*cam.cos-z*cam.sin)*cam.scale,cam.oy+(front*cam.sp-y*cam.cp)*cam.scale,front*cam.cp+y*cam.sp];
  }
  function sample(heights,u,v) {
    const x=clamp(u*LAST,0,LAST),z=clamp(v*LAST,0,LAST),a=Math.floor(x),b=Math.floor(z),fx=x-a,fz=z-b;
    const c=Math.min(a+1,LAST),d=Math.min(b+1,LAST);
    return ((1-fz)*(heights[b*N+a]*(1-fx)+heights[b*N+c]*fx)+fz*(heights[d*N+a]*(1-fx)+heights[d*N+c]*fx))*.1;
  }
  function visible(texture,channels,side,u,v) {
    if(!texture) {
      const r=Math.hypot((u-.5)*2,(v-.5)*2);
      return r<.84;
    }
    const p=(Math.round(clamp(v,0,1)*(side-1))*side+Math.round(clamp(u,0,1)*(side-1)))*channels;
    return texture[p+3]>45 && Math.max(texture[p],texture[p+1],texture[p+2])>7;
  }
  // Invert the orthographic view ray and walk from the near side into the actual
  // height field. A refined intersection keeps the project zones attached to the rock.
  function hit(cam,px,py,heights,texture,channels=4) {
    const side=texture?Math.sqrt(texture.length/channels):0;
    const right=(px-cam.ox)/cam.scale,down=(py-cam.oy)/cam.scale;
    const at=t=>{
      const front=down*cam.sp+t*cam.cp;
      const u=.5+(right*cam.cos+front*cam.sin)/WIDTH,v=.5+(-right*cam.sin+front*cam.cos)/WIDTH;
      return [u,v,DATUM-down*cam.cp+t*cam.sp];
    };
    let near=4000,far=-4000;
    for(const [pos,dir] of [[right*cam.cos+down*cam.sp*cam.sin,cam.cp*cam.sin],[-right*cam.sin+down*cam.sp*cam.cos,cam.cp*cam.cos]]){
      if(Math.abs(dir)<.000001){if(Math.abs(pos)>WIDTH/2)return null;continue;}
      const a=(-WIDTH/2-pos)/dir,b=(WIDTH/2-pos)/dir;
      near=Math.min(near,Math.max(a,b));far=Math.max(far,Math.min(a,b));
    }
    if(far>near)return null;
    let previous=near,previousGap=Infinity,nearestGap=Infinity,nearestT;
    for(let t=near;t>=far-1;t-=6){
      const [u,v,y]=at(t),gap=y-sample(heights,u,v);
      if(gap>=0&&gap<nearestGap&&visible(texture,channels,side,u,v)){nearestGap=gap;nearestT=t;}
      if(gap<=0&&previousGap>0&&visible(texture,channels,side,u,v)){
        let lo=t,hi=previous;
        for(let i=0;i<7;i++){const mid=(lo+hi)/2,[a,b,h]=at(mid);if(h>sample(heights,a,b))hi=mid;else lo=mid;}
        const [a,b]=at((lo+hi)/2);return [a,b];
      }
      previous=t;previousGap=gap;
    }
    // A ray through a sharp LiDAR summit can touch a single vertex between two
    // samples. Refine that near miss to the sub-pixel footprint of the silhouette.
    if(nearestGap<18){
      let lo=Math.max(far,nearestT-6),hi=Math.min(near,nearestT+6);
      const gapAt=t=>{const [u,v,y]=at(t);return y-sample(heights,u,v);};
      for(let i=0;i<10;i++){const a=(2*lo+hi)/3,b=(lo+2*hi)/3;if(gapAt(a)<gapAt(b))hi=b;else lo=a;}
      const t=(lo+hi)*.5,[u,v]=at(t);
      if(gapAt(t)<Math.max(.7,.65/cam.scale)&&visible(texture,channels,side,u,v))return [u,v];
    }
    return null;
  }
  function closest(stops,u,v) {
    let id=0,best=Infinity;
    stops.forEach((s,i)=>{const d=(s.at[0]-u)**2+(s.at[1]-v)**2;if(d<best){best=d;id=i;}});
    return id;
  }
  // A textured triangle renderer also serves systems without WebGL. A depth buffer
  // handles ridgeline occlusion, and full-resolution surface lighting survives LOD changes.
  function software(cam,heights,texture,channels,step=5) {
    const textureSize=Math.sqrt(texture.length/channels);
    const {w,h}=cam, data=new Uint8ClampedArray(w*h*4), depth=new Float32Array(w*h).fill(-Infinity);
    for(let i=3;i<data.length;i+=4)data[i]=255;
    const side=Math.ceil(LAST/step)+1, total=side*side;
    const sx=new Float32Array(total),sy=new Float32Array(total),sz=new Float32Array(total);
    const coords=Array.from({length:side},(_,i)=>Math.min(1,i*step/LAST));
    for(let j=0;j<side;j++)for(let i=0;i<side;i++){
      const u=coords[i],v=coords[j],k=j*side+i;
      const p=project(cam,u,v,heights[Math.min(j*step,LAST)*N+Math.min(i*step,LAST)]*.1);
      sx[k]=p[0];sy[k]=p[1];sz[k]=p[2];
    }
    function tri(a,b,c,au,av,bu,bv,cu,cv){
      const ax=sx[a],ay=sy[a],bx=sx[b],by=sy[b],cx=sx[c],cy=sy[c];
      const det=(bx-ax)*(cy-ay)-(by-ay)*(cx-ax);
      if(Math.abs(det)<.00001)return;
      const x0=Math.max(0,Math.floor(Math.min(ax,bx,cx))),x1=Math.min(w-1,Math.ceil(Math.max(ax,bx,cx)));
      const y0=Math.max(0,Math.floor(Math.min(ay,by,cy))),y1=Math.min(h-1,Math.ceil(Math.max(ay,by,cy)));
      const du=(cy-ay)/det,dv=(ay-by)/det,eu=(ax-cx)/det,ev=(bx-ax)/det,az=sz[a],dz1=sz[b]-az,dz2=sz[c]-az;
      for(let y=y0;y<=y1;y++){
        let u=(x0+.5-ax)*du+(y+.5-ay)*eu,v=(x0+.5-ax)*dv+(y+.5-ay)*ev;
        for(let x=x0;x<=x1;x++,u+=du,v+=dv){
          if(u<-.0001||v<-.0001||u+v>1.0001)continue;
          const k=y*w+x,z=az+dz1*u+dz2*v;
          if(z<=depth[k])continue;
          const tx=clamp(Math.round((au+u*(bu-au)+v*(cu-au))*(textureSize-1)),0,textureSize-1);
          const ty=clamp(Math.round((av+u*(bv-av)+v*(cv-av))*(textureSize-1)),0,textureSize-1);
          const p=(ty*textureSize+tx)*channels, rr=texture[p],gg=texture[p+1],bb=texture[p+2];
          const opacity=texture[p+3]/255;
          if(opacity<.005)continue;
          depth[k]=z;const pixel=k*4;
          data[pixel]=rr*opacity+data[pixel]*(1-opacity);
          data[pixel+1]=gg*opacity+data[pixel+1]*(1-opacity);
          data[pixel+2]=bb*opacity+data[pixel+2]*(1-opacity);
        }
      }
    }
    for(let row=0;row<side-1;row++)for(let col=0;col<side-1;col++){
      const i=cam.sin>=0?col:side-2-col,j=cam.cos>=0?row:side-2-row;
      const a=j*side+i,b=a+1,c=a+side,d=c+1;
      const u=coords[i],v=coords[j],uu=coords[i+1],vv=coords[j+1];
      tri(a,c,b,u,v,u,vv,uu,v);tri(b,c,d,uu,v,u,vv,uu,vv);
    }
    return data;
  }
  return {N,LAST,WIDTH,TEX,DATUM,initial,unpackHeights,clamp,camera,project,sample,hit,closest,software};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=Summit;

function terrainGPU(canvas,heights,stone,smallerStone) {
  const gl=canvas.getContext('webgl2',{alpha:false,antialias:true,depth:true,powerPreference:'high-performance'});
  if(!gl)throw Error('WebGL 2 unavailable');
  const vertex=`#version 300 es
  precision highp float;
  precision highp int;
  uniform highp usampler2D elevations;
  uniform vec4 view;
  uniform vec4 screen;
  out vec2 uv;
  void main(){
    int side=textureSize(elevations,0).x;
    ivec2 cell=ivec2(gl_VertexID%side,gl_VertexID/side);
    uv=vec2(cell)/float(side-1);
    vec2 pos=(uv-.5)*4200.;
    float y=float(texelFetch(elevations,cell,0).r)*.1-3000.;
    float across=pos.x*view.x-pos.y*view.y;
    float front=pos.x*view.y+pos.y*view.x;
    float down=front*view.z-y*view.w;
    float depth=front*view.w+y*view.z;
    gl_Position=vec4(across*screen.x+screen.z,-down*screen.y+screen.w,-depth/7000.,1.);
  }`;
  const fragment=`#version 300 es
  precision highp float;
  uniform sampler2D material;
  in vec2 uv;
  out vec4 color;
  void main(){
    vec2 res=vec2(textureSize(material,0));
    vec4 lit=texture(material,(uv*(res-1.)+.5)/res);
    if(lit.a<.005)discard;
    color=lit;
  }`;
  function shader(type,source){
    const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);
    if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(s));
    return s;
  }
  const program=gl.createProgram();
  for(const [type,src] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]])gl.attachShader(program,shader(type,src));
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);gl.bindVertexArray(gl.createVertexArray());
  const uniform=name=>gl.getUniformLocation(program,name), view=uniform('view'),screen=uniform('screen');
  function bindTexture(unit,name,filter){
    gl.activeTexture(gl.TEXTURE0+unit);gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,filter);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,filter);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.uniform1i(uniform(name),unit);
  }
  gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);
  bindTexture(0,'elevations',gl.NEAREST);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.R16UI,Summit.N,Summit.N,0,gl.RED_INTEGER,gl.UNSIGNED_SHORT,heights);
  bindTexture(1,'material',gl.LINEAR);
  const bitmap=stone.naturalWidth<=gl.getParameter(gl.MAX_TEXTURE_SIZE)?stone:smallerStone;
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,bitmap);
  gl.generateMipmap(gl.TEXTURE_2D);
  const anisotropy=gl.getExtension('EXT_texture_filter_anisotropic');
  if(anisotropy)gl.texParameterf(gl.TEXTURE_2D,anisotropy.TEXTURE_MAX_ANISOTROPY_EXT,Math.min(8,gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
  const buffers=new Map();
  function mesh(stride,reverseX,reverseZ){
    const key=stride+':'+reverseX+':'+reverseZ;
    if(buffers.has(key))return buffers.get(key);
    if(stride===1)for(const [id,old] of buffers)if(id.startsWith('1:')){gl.deleteBuffer(old.buf);buffers.delete(id);}
    const side=Summit.LAST/stride+1, indices=new Uint32Array((side-1)*(side*2+1));let k=0;
    for(let row=0;row<side-1;row++){
      for(let col=0;col<side;col++){
        const x=reverseX?side-1-col:col,y=reverseZ?side-2-row:row;
        const a=y*stride*Summit.N+x*stride;
        // Keep the same diagonal on both sweep directions.
        if(reverseX){indices[k++]=a+stride*Summit.N;indices[k++]=a;}
        else{indices[k++]=a;indices[k++]=a+stride*Summit.N;}
      }
      indices[k++]=0xffffffff;
    }
    const buf=gl.createBuffer();gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,buf);gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,indices,gl.STATIC_DRAW);
    const item={buf,count:k};buffers.set(key,item);return item;
  }
  gl.enable(gl.DEPTH_TEST);gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.clearColor(0,0,0,1);
  return (cam,interacting,orbiting)=>{
    gl.viewport(0,0,cam.w,cam.h);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    gl.uniform4f(view,cam.cos,cam.sin,cam.sp,cam.cp);
    gl.uniform4f(screen,cam.scale*2/cam.w,cam.scale*2/cam.h,cam.ox*2/cam.w-1,1-cam.oy*2/cam.h);
    const close=cam.scale>.70;
    const stride=orbiting?(close?2:4):interacting?(close?4:cam.w<1000?8:6):(close?1:2);
    const m=mesh(stride,cam.sin<0,cam.cos<0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,m.buf);gl.drawElements(gl.TRIANGLE_STRIP,m.count,gl.UNSIGNED_INT,0);
  };
}

(async () => {
  const $=id=>document.getElementById(id);
  const shell=$('scene'),gpu=$('gpu'),soft=$('soft'),poster=$('poster'),card=$('card'),hint=$('hint');
  const entries=JSON.parse($('entries').textContent);
  // Preserve links shared before the mountain became the homepage.
  const sections = new Set(['main','home','featured','projects','experience','beyond','photography','terrain','contact']);
  function openExistingSection() {
    const id = location.hash.slice(1);
    if (id !== 'portfolio' && !sections.has(id)) return false;
    location.replace('/portfolio' + location.search + (id === 'portfolio' ? '' : '#' + id));
    return true;
  }
  if (openExistingSection()) return;
  const response = await fetch('/summit-height.bin');
  if (!response.ok) throw Error('Terrain unavailable');
  const heights = Summit.unpackHeights(new Uint8Array(await response.arrayBuffer()));
  const state = {...Summit.initial};
  const summitEntry={id:'portfolio',pin:'Enter portfolio'};
  const peakHeight=Summit.sample(heights,.5,.5),entryZoom=2.2;
  const touches=new Map();
  const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
  const turnDuration=120000,resumeDelay=2000;
  let orbitFrame=0,orbitTimer=0,lastOrbitFrame=null;
  let texture,accelerated=null,softCtx=null,camera,drawRequest=0,settle=0,hoverRequest=0,hoverTimer=0,pendingPoint=null;
  let gesture=null,activeId='',ready=false,inMotion=false,opener=null;
  function hideHint(){clearTimeout(hoverTimer);hint.hidden=true;hint.dataset.id='';}
  function orbitAllowed(){
    return ready&&!document.hidden&&!reducedMotion.matches&&!touches.size&&!card.open;
  }
  function scheduleOrbit(delay=0){
    cancelAnimationFrame(orbitFrame);clearTimeout(orbitTimer);lastOrbitFrame=null;
    if(!orbitAllowed())return;
    if(delay)orbitTimer=setTimeout(()=>scheduleOrbit(),delay);
    else orbitFrame=requestAnimationFrame(rotate);
  }
  function rotate(now){
    orbitFrame=0;
    if(!orbitAllowed())return;
    if(lastOrbitFrame===null)lastOrbitFrame=now;
    const elapsed=now-lastOrbitFrame;
    if(!drawRequest&&elapsed>=(accelerated?1000/40:1000/18)){
      state.yaw=(state.yaw+Math.min(elapsed,250)*2*Math.PI/turnDuration)%(2*Math.PI);
      lastOrbitFrame=now;draw(0,true);
      if(pendingPoint)updateHover();
    }
    orbitFrame=requestAnimationFrame(rotate);
  }
  function redraw(moving=false) {
    inMotion=moving;
    if(!drawRequest)drawRequest=requestAnimationFrame(draw);
  }
  function settleFrame(){clearTimeout(settle);settle=setTimeout(()=>redraw(false),120);}
  function draw(_time,orbiting=false) {
    drawRequest=0;const w=shell.clientWidth,h=shell.clientHeight;
    if(w<2||h<2)return;
    camera=Summit.camera(w,h,state,w);
    if(!ready)return;
    const canvas=accelerated?gpu:soft;
    const dpr=accelerated?Math.min(devicePixelRatio||1,orbiting?1.85:2.5,(orbiting?2400:3360)/Math.max(w,h)):
      orbiting?Math.min(devicePixelRatio||1,1,1000/Math.max(w,h)):
      Math.min(devicePixelRatio||1,inMotion ? .74 : 1.25,(inMotion?760:1600)/Math.max(w,h));
    const rw=Math.max(2,Math.round(w*dpr)),rh=Math.max(2,Math.round(h*dpr));
    if(canvas.width!==rw||canvas.height!==rh){canvas.width=rw;canvas.height=rh;}
    const cam=Summit.camera(rw,rh,state,w);
    if(accelerated)accelerated(cam,inMotion,orbiting);
    else if(softCtx){
      const rgba=Summit.software(cam,heights,texture,4,orbiting?12:inMotion?16:cam.scale>.70?4:6);
      softCtx.putImageData(new ImageData(rgba,rw,rh),0,0);
    }else return;
    canvas.hidden=false;poster.hidden=true;
  }
  function useSoftware(){
    accelerated=null;gpu.hidden=true;
    softCtx=soft.getContext('2d',{alpha:false});
    ready=Boolean(softCtx&&texture);
    if(!ready){poster.hidden=false;Object.assign(state,Summit.initial);}
    redraw();scheduleOrbit();
  }
  gpu.addEventListener('webglcontextlost',e=>{e.preventDefault();useSoftware();});
  async function start() {
    const material=new Image();
    material.src='/summit-rock.webp';
    await material.decode();
    const sampler=document.createElement('canvas');
    sampler.width=sampler.height=Math.min(2048,material.naturalWidth);
    const samplerContext=sampler.getContext('2d',{willReadFrequently:true});
    if(!samplerContext)return;
    samplerContext.drawImage(material,0,0,sampler.width,sampler.height);texture=samplerContext.getImageData(0,0,sampler.width,sampler.height).data;
    try{accelerated=terrainGPU(gpu,heights,material,sampler);ready=true;redraw();scheduleOrbit();}
    catch{useSoftware();}
    sampler.width=sampler.height=1;
  }
  function pickingCamera(){
    const w=shell.clientWidth,h=shell.clientHeight;
    if(ready||poster.hidden)return Summit.camera(w,h,state,w);
    const mobile=w<=650,pw=mobile?550:1700,ph=mobile?860:980;
    const scale=Math.min(w/pw,h/ph),c=Summit.camera(pw,ph,Summit.initial,mobile?390:pw);
    return {...c,w,h,scale:c.scale*scale,ox:(w-pw*scale)/2+c.ox*scale,oy:(h-ph*scale)/2+c.oy*scale};
  }
  function summitPoint(c=pickingCamera()){
    const [x,y]=Summit.project(c,.5,.5,peakHeight);return {x,y};
  }
  function nearPeak(x,y,radius,c=pickingCamera()){
    const p=summitPoint(c),bounds=shell.getBoundingClientRect();
    return Math.hypot(x-bounds.left-p.x,y-bounds.top-p.y)<=radius;
  }
  function hit(x,y,touch=false) {
    const bounds=shell.getBoundingClientRect(),c=pickingCamera();
    if(nearPeak(x,y,(touch?23:15)+Math.min(8,3*(state.zoom-1)),c))return summitEntry;
    const uv=Summit.hit(c,x-bounds.left,y-bounds.top,heights,texture);
    return uv?entries[Summit.closest(entries,...uv)]:null;
  }
  function hover(x,y) {
    pendingPoint=[x,y];if(hoverRequest)return;
    hoverRequest=requestAnimationFrame(()=>{hoverRequest=0;updateHover();});
  }
  function updateHover(){
      if(touches.size||card.open||!pendingPoint)return;
      const [x,y]=pendingPoint,s=hit(x,y);shell.style.cursor=s?'pointer':'grab';
      if(!s){hideHint();return;}
      if(hint.dataset.id!==s.id){
        hideHint();hint.dataset.id=s.id;
        hoverTimer=setTimeout(()=>{if(!touches.size&&!card.open&&pendingPoint){hint.textContent=s.pin;hint.hidden=false;moveHint(...pendingPoint);}},180);
      }
      moveHint(x,y);
  }
  function moveHint(x,y){
    hint.style.left=Math.max(4,Math.min(innerWidth-hint.offsetWidth-8,x+15))+'px';
    hint.style.top=Math.max(6,Math.min(innerHeight-hint.offsetHeight-8,y+15))+'px';
  }
  function el(tag,cls,text){const n=document.createElement(tag);if(cls)n.className=cls;if(text)n.textContent=text;return n;}
  function fragment(){return location.hash.slice(1).split('/').pop();}
  function select(id){
    if(id===summitEntry.id){location.assign('/portfolio');return;}
    if(!card.open)opener=document.activeElement;
    if(fragment()===id){showRoute();return;}
    location.hash='mountain/'+id;
  }
  function closeCard(){
    if(!card.open)return;
    // Replacing this fragment also works for locally opened HTML files.
    try{history.replaceState(null,'',location.href.split('#')[0]);}catch{location.hash='';}
    card.close();activeId='';hideHint();scheduleOrbit(resumeDelay);
    if(opener?.isConnected&&opener!==document.body)opener.focus({preventScroll:true});
    else shell.focus({preventScroll:true});
  }
  function showRoute(){
    const id=fragment(),s=entries.find(s=>s.id===id),index=id==='projects';
    if(openExistingSection())return;
    if(!s&&!index){if(card.open)card.close();activeId='';scheduleOrbit(resumeDelay);return;}
    activeId=id;hideHint();pendingPoint=null;
    const content=$('content');content.replaceChildren();$('index').hidden=index;$('notes').hidden=!index;$('notes').open=false;
    const title=el('h2','',index?'Portfolio':s.title);title.id='title';title.tabIndex=-1;content.append(title);
    if(index){
      for(const project of entries){
        const link=el('button','entry',project.title);link.type='button';link.onclick=()=>select(project.id);content.append(link);
      }
    }else{
      content.append(el('p','meta',s.meta));
      for(const p of s.body)content.append(el('p','body',p));
      if(s.image){
        const fig=el('figure','image'),img=el('img');img.src=s.image;img.alt=s.alt||'';fig.append(img);
        if(s.caption)fig.append(el('figcaption','',s.caption));content.append(fig);
      }
      if(s.link){const link=el('a','more',s.action);link.href=s.link;content.append(link);}
    }
    if(!card.open)card.showModal();scheduleOrbit();title.focus({preventScroll:true});card.scrollTop=0;
  }
  $('browse').onclick=()=>select('projects');$('index').onclick=()=>select('projects');$('close').onclick=closeCard;
  card.addEventListener('cancel',e=>{e.preventDefault();closeCard();});
  card.addEventListener('click',e=>{
    if(e.target!==card)return;
    const r=card.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeCard();
  });
  const point=e=>({x:e.clientX,y:e.clientY});
  function zoomAt(start,next,from,to=from){
    const w=shell.clientWidth,h=shell.clientHeight;
    state.zoom=Summit.clamp(next,.67,3.4);
    const factor=state.zoom/start.zoom,originX=(.5+start.panX)*w,originY=(.48+start.panY)*h;
    state.panX=Summit.clamp((to.x-(from.x-originX)*factor)/w-.5,-1.5,1.5);
    state.panY=Summit.clamp((to.y-(from.y-originY)*factor)/h-.48,-1.5,1.5);
  }
  function zoomToward(start,next,from,to=from,touch=false){
    const previous=state.zoom;
    zoomAt(start,next,from,to);
    if(state.zoom>previous+.0001&&state.zoom>=entryZoom&&nearPeak(to.x,to.y,touch?48:34)&&fragment()!=='portfolio'){
      select('portfolio');
    }
  }
  function resetGesture(canTap=false,pan=false){
    const p=[...touches.values()];
    if(!p.length){gesture=null;return;}
    gesture={start:p[0],...state,pan,center:p.length>1?{x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2}:p[0],
      dist:p.length>1?Math.max(1,Math.hypot(p[1].x-p[0].x,p[1].y-p[0].y)):0,canTap};
  }
  shell.addEventListener('pointerdown',e=>{
    if(e.button!==0)return;
    touches.set(e.pointerId,point(e));scheduleOrbit();shell.setPointerCapture(e.pointerId);
    pendingPoint=null;hideHint();resetGesture(touches.size===1,e.shiftKey);
  });
  shell.addEventListener('pointermove',e=>{
    if(!touches.has(e.pointerId)){if(e.pointerType==='mouse')hover(e.clientX,e.clientY);return;}
    touches.set(e.pointerId,point(e));const p=[...touches.values()];
    if(p.length>1){
      gesture.canTap=false;
      if(!ready)return;
      zoomToward(gesture,gesture.zoom*Math.hypot(p[1].x-p[0].x,p[1].y-p[0].y)/gesture.dist,gesture.center,
        {x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2},true);
    }else{
      const dx=p[0].x-gesture.start.x,dy=p[0].y-gesture.start.y;
      if(gesture.canTap&&Math.hypot(dx,dy)<5)return;
      gesture.canTap=false;if(!ready)return;
      if(gesture.pan)zoomAt(gesture,gesture.zoom,gesture.start,p[0]);
      else{
        state.yaw=gesture.yaw+dx/Math.max(340,shell.clientWidth)*3.7;
        state.pitch=Summit.clamp(gesture.pitch+dy/Math.max(320,shell.clientHeight)*1.45,.06,1.18);
      }
    }
    shell.style.cursor='grabbing';redraw(true);
  });
  function release(e,cancelled){
    if(!touches.has(e.pointerId))return;
    const tap=!cancelled&&touches.size===1&&gesture?.canTap;
    touches.delete(e.pointerId);
    if(shell.hasPointerCapture(e.pointerId))shell.releasePointerCapture(e.pointerId);
    resetGesture(false);shell.style.cursor='grab';
    if(touches.size===0){redraw(false);scheduleOrbit(resumeDelay);}
    if(tap){const entry=hit(e.clientX,e.clientY,e.pointerType==='touch');if(entry)select(entry.id);}
  }
  shell.addEventListener('pointerup',e=>release(e,false));shell.addEventListener('pointercancel',e=>release(e,true));
  shell.addEventListener('lostpointercapture',e=>release(e,true));
  shell.addEventListener('pointerleave',()=>{pendingPoint=null;hideHint();});
  shell.addEventListener('wheel',e=>{
    e.preventDefault();if(!ready)return;
    const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?innerHeight:1);
    zoomToward({...state},state.zoom*Math.exp(-Summit.clamp(delta,-160,160)*.0018),point(e));
    hideHint();redraw(true);settleFrame();scheduleOrbit(resumeDelay);
  },{passive:false});
  window.addEventListener('keydown',e=>{
    if(card.open||e.ctrlKey||e.metaKey||e.altKey)return;
    if(e.key==='?'||((e.key==='Enter'||e.key===' ')&&(e.target===shell||e.target===document.body))){
      e.preventDefault();select(e.key==='?'?'projects':'portfolio');return;
    }
    if(!ready)return;
    const actions={ArrowLeft:()=>state.yaw-=.15,ArrowRight:()=>state.yaw+=.15,
      ArrowUp:()=>state.pitch=Summit.clamp(state.pitch+.08,.06,1.18),ArrowDown:()=>state.pitch=Summit.clamp(state.pitch-.08,.06,1.18),
      '+':()=>state.zoom=Summit.clamp(state.zoom*1.17,.67,3.4),'=':()=>state.zoom=Summit.clamp(state.zoom*1.17,.67,3.4),
      '-':()=>state.zoom=Summit.clamp(state.zoom/1.17,.67,3.4),Home:()=>Object.assign(state,Summit.initial)};
    if(actions[e.key]){e.preventDefault();actions[e.key]();hideHint();redraw();scheduleOrbit(resumeDelay);}
  });
  window.addEventListener('hashchange',showRoute);window.addEventListener('resize',()=>redraw());
  document.addEventListener('visibilitychange',()=>scheduleOrbit());
  reducedMotion.addEventListener('change',()=>{scheduleOrbit();if(ready)redraw();});
  $('static-entry').hidden=true;showRoute();redraw();start().catch(useSoftware);
})().catch(() => { document.getElementById('static-entry').hidden=false; });
