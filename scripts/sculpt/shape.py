# The bull and the bear in the exact pose of the app's own two silhouettes, given real volume.
# Works in the silhouettes' units: x to the right, y up (the drawing's y turned over), z towards the viewer.
import numpy as np, json, sys
from skimage import measure
from scipy import ndimage
import fast_simplification as fs
POLY=json.load(open('outlines.json')); H={'bull':63.3,'bear':95.1}
V=lambda *a:np.array(a,float)
def rot(ax,deg):
    t=np.radians(deg); c,s=np.cos(t),np.sin(t)
    return {'z':np.array([[c,-s,0],[s,c,0],[0,0,1.]]),'x':np.array([[1,0,0],[0,c,-s],[0,s,c]]),'y':np.array([[c,0,s],[0,1,0],[-s,0,c]])}[ax]
def smin(a,b,k):
    h=np.maximum(k-np.abs(a-b),0)/k; return np.minimum(a,b)-h*h*k*.25
def raster(polys,res=.2,pad=8,w=100,h=96):
    nx,ny=int((w+2*pad)/res),int((h+2*pad)/res); X,Y=np.meshgrid(-pad+res*(np.arange(nx)+.5),-pad+res*(np.arange(ny)+.5),indexing='ij')
    m=np.zeros((nx,ny),bool)
    for P in polys:
        P=np.array(P,float); x0,y0=P[:,0],P[:,1]; x1,y1=np.roll(x0,-1),np.roll(y0,-1); q=np.zeros_like(m)
        for a,b,c,d in zip(x0,y0,x1,y1):
            if b==d: continue
            q^=((b>Y)!=(d>Y))&(X<(c-a)*(Y-b)/(d-b)+a)
        m^=q
    sd=(ndimage.distance_transform_edt(~m)-ndimage.distance_transform_edt(m))*res
    return ndimage.gaussian_filter(sd,1.5),res,pad
class Shape:
    def __init__(s,name): s.name=name; s.h=H[name]; s.bones=[]; s.parts={}; s.outline=s.table([P for P in POLY[name]])
    def table(s,polys): return raster(polys)
    def d2(s,T,p):
        sd,res,pad=T; return ndimage.map_coordinates(sd,[(p[:,0]+pad)/res-.5,(s.h-p[:,1]+pad)/res-.5],order=1,mode='nearest')
    def pt(s,q): return V(q[0],s.h-q[1],q[2] if len(q)>2 else 0)
    def bone(s,n,par,q): s.bones.append((n,par,s.pt(q).tolist()))
    def add(s,mat,bone,f,k=2.,stage=0): s.parts.setdefault(mat,[]).append((bone,f,k,stage))
    # a drawn outline blown up like a cushion: zc its middle, w its half width, R how far the rounding reaches in
    def puff(s,bone,poly,zc,w,R,k=2.,stage=0,mat='body',lean=0,yc=0):
        T=s.table([poly])
        def f(p):
            d=s.d2(T,p); z=(p[:,2]-zc-lean*(p[:,1]-yc))*R/w
            u=np.maximum(R+d,0); return np.where(d>0,np.sqrt(np.maximum(d,0)**2+np.maximum(np.abs(p[:,2]-zc)-w*.3,0)**2*.5+1e-9)*.9, np.sqrt(u*u+z*z)-R)*1. if False else np.sqrt(u*u+z*z)-R
        s.add(mat,bone,f,k,stage)
    def cone(s,mat,bone,a,b,r1,r2,k=1.2,stage=1):
        a,b=s.pt(a),s.pt(b); ba=b-a; l2=ba@ba
        def f(p):
            pa=p-a; h=np.clip((pa@ba)/l2,0,1); return np.linalg.norm(pa-h[:,None]*ba,axis=1)-(r1+(r2-r1)*h)
        s.add(mat,bone,f,k,stage)
    def ell(s,mat,bone,c,r,deg=0,k=1.5,stage=0,R=None):
        c=s.pt(c); r=V(*r); M=rot('z',deg) if R is None else R
        def f(p):
            q=(p-c)@M; k0=np.linalg.norm(q/r,axis=1); k1=np.linalg.norm(q/(r*r),axis=1); return np.where(k1>1e-9,k0*(k0-1)/np.maximum(k1,1e-9),-r.min())
        s.add(mat,bone,f,k,stage)
    def curve(s,mat,bone,P,r0,r1,k=.4,n=6,pw=1.3,stage=1,ring=0):
        P=np.array(P,float); Q=np.vstack([2*P[0]-P[1],P,2*P[-1]-P[-2]]); out=[]
        for i in range(1,len(Q)-2):
            for t in np.linspace(0,1,n,endpoint=False):
                a,b,c,d=Q[i-1:i+3]; out.append(.5*((2*b)+(-a+c)*t+(2*a-5*b+4*c-d)*t*t+(-a+3*b-3*c+d)*t**3))
        out.append(P[-1]); m=len(out)-1; rr=lambda j:r1+(r0-r1)*(1-(j/m)**pw)+(ring if j%2 and j<m*.5 else 0)
        for j in range(m): s.cone(mat,bone,out[j],out[j+1],rr(j),rr(j+1),k,stage)
    def field(s,mat,p,trim=True):
        d=None
        P=s.parts[mat]
        for st in(0,1,2):
            for b,f,k,g in P:
                if g!=st: continue
                e=f(p); d=(-smin(-d,e,-k) if k<0 else e if d is None else smin(d,e,k))
            if st==0 and mat=='body' and d is not None: d=-smin(-d,-(s.d2(s.outline,p)-.15),.8)   # nothing of the trunk leaves the drawing
        if mat=='horn': d=np.maximum(d,.35-p[:,1])      # hooves and claws end flat on the ground
        return d
    def side(s,x,y,z=1):      # where the skin is at this spot of the drawing, seen from the side
        t=np.arange(24,0,-.05); p=np.empty((len(t),3)); p[:,0]=x; p[:,1]=s.h-y; p[:,2]=t*z; q=np.argwhere(s.field('body',p)<0); return float(t[q[0,0]])*z if len(q) else 0.
    def weights(s,mat,p,soft):
        idx={b[0]:i for i,b in enumerate(s.bones)}; D=np.full((len(p),len(s.bones)),999.)
        for b,f,k,g in s.parts[mat]:
            if k>0: D[:,idx[b]]=np.minimum(D[:,idx[b]],f(p))
        w=np.exp(-(D-D.min(1,keepdims=True))/soft); o=np.argsort(-w,1)[:,:4]; ww=np.take_along_axis(w,o,1); ww[ww<.02]=0; ww/=ww.sum(1,keepdims=True); return o,ww
    def grid(s,mat,lo,hi,res):
        n=np.ceil((hi-lo)/res).astype(int)+1; ax=[lo[i]+res*np.arange(n[i]) for i in range(3)]; d=np.empty(n,np.float32)
        yz=np.stack(np.meshgrid(ax[1],ax[2],indexing='ij'),-1).reshape(-1,2); st=max(1,int(300000//len(yz)))
        for i in range(0,n[0],st):
            xs=ax[0][i:i+st]; p=np.empty((len(xs)*len(yz),3)); p[:,0]=np.repeat(xs,len(yz)); p[:,1:]=np.tile(yz,(len(xs),1)); d[i:i+st]=s.field(mat,p).reshape(len(xs),n[1],n[2])
        return d
    def mesh(s,mat,res,tris,soft=1.6,blur=0.):
        lo,hi=V(-9,-3,-30),V(109,s.h+6,30); c=.8; q=np.argwhere(s.grid(mat,lo,hi,c)<c*1.2); lo,hi=lo+q.min(0)*c-2*c,lo+q.max(0)*c+2*c
        d=s.grid(mat,lo,hi,res).astype(float)
        if blur: d=ndimage.gaussian_filter(d,blur)
        v,f,_,_=measure.marching_cubes(d,0,spacing=(res,)*3); v=v+lo
        v=v.astype(np.float32); f=f.astype(np.int32)
        for agg in (3,5,7,9,10,10,10):
            if len(f)<=tris*1.03: break
            v,f=fs.simplify(v,f,target_count=tris,agg=agg)
        v=np.asarray(v,float); f=np.asarray(f); dd=ndimage.gaussian_filter(d,1.1); at=((v-lo)/res).T
        g=np.stack([ndimage.map_coordinates(x,at,order=1,mode='nearest') for x in np.gradient(dd,res)],1); g/=np.maximum(np.linalg.norm(g,axis=1,keepdims=True),1e-9)
        ao=np.zeros(len(v))
        for h,wt in((1.2,.3),(3.,.35),(6.,.35)): ao+=wt*np.clip(ndimage.map_coordinates(d,((v+g*h-lo)/res).T,order=1,mode='nearest')/h,0,1)
        fn=np.cross(v[f[:,1]]-v[f[:,0]],v[f[:,2]]-v[f[:,0]])
        if (np.einsum('ij,ij->i',fn,g[f[:,0]])>0).mean()<.5: f=f[:,::-1]
        o,w=s.weights(mat,v,soft); return v,g,f,o,w,ao
    def out(s,scale,ox,parts):
        T=lambda v:np.round((v-V(ox,0,0))*scale,4); r=dict(bones=[(n,p,T(np.array(q)).tolist()) for n,p,q in s.bones],parts={})
        for mat,res,tris,soft,blur in parts:
            if mat not in s.parts: continue
            v,g,f,o,w,ao=s.mesh(mat,res,tris,soft,blur); r['parts'][mat]=dict(p=T(v).ravel().tolist(),n=np.round(g,3).ravel().tolist(),i=f.ravel().tolist(),j=o.ravel().tolist(),w=np.round(w,4).ravel().tolist(),a=np.round(np.clip(ao,0,1),3).tolist())
        json.dump(r,open(s.name+'.json','w')); print(s.name,{k:len(q['i'])//3 for k,q in r['parts'].items()},flush=True)
