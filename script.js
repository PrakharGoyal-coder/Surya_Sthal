const Z=12,TS=256,R=Math.PI/180,HALF=45,AZ0=-120,DAZ=7.5,NAZ=33,TILT=25*R,PR=0.8;
const $=i=>document.getElementById(i);
const map=L.map('map').setView([30.41,79.32],12);
const sat=L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{maxZoom:18,attribution:'Imagery © Esri'}).addTo(map);
const osm=L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:18,attribution:'© OpenStreetMap contributors'});
L.control.layers({Satellite:sat,Map:osm}).addTo(map);
let S=null,layer=null,marks=[],picks=[],run=0;
let bestMarkers = [];
const lonX=lon=>(lon+180)/360*2**Z*TS;
const latY=lat=>(1-Math.asinh(Math.tan(lat*R))/Math.PI)/2*2**Z*TS;
const xLon=x=>x/(2**Z*TS)*360-180;
const yLat=y=>Math.atan(Math.sinh(Math.PI*(1-2*y/(2**Z*TS))))/R;
function say(t,e){$('status').textContent=t;$('status').className=e?'err':''}
async function getJSON(u){const r=await fetch(u);if(!r.ok)throw Error('Service answered '+r.status);return r.json()}

async function find(q){
  try{const g=await getJSON('https://geocoding-api.open-meteo.com/v1/search?count=10&countryCode=IN&name='+encodeURIComponent(q));
    const l=g.results||[],p=l.find(x=>x.admin1==='Uttarakhand')||l[0];
    if(p)return{lat:p.latitude,lon:p.longitude,name:[p.name,p.admin2,p.admin1].filter(Boolean).join(', ')}}catch(e){}
  const n=await getJSON('https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=in&q='+encodeURIComponent(q));
  if(!n.length)throw Error('Village not found. Move the map there and use the button below the search box.');
  return{lat:+n[0].lat,lon:+n[0].lon,name:n[0].display_name}
}
function tile(x,y){return new Promise((ok,no)=>{const i=new Image();i.crossOrigin='anonymous';
  i.onload=()=>ok(i);i.onerror=()=>no(Error('The height map did not load. Check your internet.'));
  i.src=`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`})}
async function heights(lat,lon){
  const cx=lonX(lon),cy=latY(lat),tx=Math.floor(cx/TS)-1,ty=Math.floor(cy/TS)-1,W=TS*3;
  const c=document.createElement('canvas');c.width=c.height=W;const g=c.getContext('2d',{willReadFrequently:true});
  const jobs=[];for(let j=0;j<3;j++)for(let i=0;i<3;i++)jobs.push(tile(tx+i,ty+j).then(m=>g.drawImage(m,i*TS,j*TS)));
  await Promise.all(jobs);
  const d=g.getImageData(0,0,W,W).data,h=new Float32Array(W*W);
  for(let k=0;k<h.length;k++)h[k]=d[4*k]*256+d[4*k+1]+d[4*k+2]/256-32768;
  return{h,W,ox:tx*TS,oy:ty*TS,cx:Math.round(cx-tx*TS),cy:Math.round(cy-ty*TS),m:156543.034*Math.cos(lat*R)/2**Z}
}
async function weather(lat,lon){
  const y=new Date().getUTCFullYear()-1;
  const w=await getJSON(`https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}&start_date=${y}-01-01&end_date=${y}-12-31&hourly=direct_normal_irradiance,diffuse_radiation&timezone=GMT`);
  const D=new Float64Array(288),F=new Float64Array(288),N=new Float64Array(288);
  w.hourly.time.forEach((t,i)=>{const a=w.hourly.direct_normal_irradiance[i],b=w.hourly.diffuse_radiation[i];if(a==null||b==null)return;
    const k=(+t.slice(5,7)-1)*24+ +t.slice(11,13);D[k]+=a;F[k]+=b;N[k]++});
  if(!N.some(v=>v))throw Error('No weather');
  for(let k=0;k<288;k++)if(N[k]){D[k]/=N[k];F[k]/=N[k]}
  return{D,F,year:y}
}
const MD=[31,28,31,30,31,30,31,31,30,31,30,31],MID=[17,47,75,105,135,162,198,228,258,288,318,344];
function sun(lat,lon,n,utc){
  const B=2*Math.PI*(n-81)/364,eot=9.87*Math.sin(2*B)-7.53*Math.cos(B)-1.5*Math.sin(B),dec=23.45*R*Math.sin(2*Math.PI*(284+n)/365);
  const w=15*(utc+lon/15+eot/60-12)*R,s=Math.sin(lat*R)*Math.sin(dec)+Math.cos(lat*R)*Math.cos(dec)*Math.cos(w);
  return{alt:Math.asin(s),az:Math.atan2(Math.sin(w),Math.cos(w)*Math.sin(lat*R)-Math.tan(dec)*Math.cos(lat*R))}
}
function sunList(lat,lon,wx){
  const out=[];
  for(let m=0;m<12;m++)for(let h=0;h<24;h++)for(let k=0;k<3;k++){
    const s=sun(lat,lon,MID[m],(h-1+(k+.5)/3+24)%24);if(s.alt<=0.01)continue;
    let dni,dif;
    if(wx){dni=wx.D[m*24+h];dif=wx.F[m*24+h]}
    else{const a=1/Math.sin(s.alt);dni=1353*0.7**(a**0.678);dif=0.1*dni+40*Math.sin(s.alt)}
    const ci=Math.max(Math.sin(s.alt)*Math.cos(TILT)+Math.cos(s.alt)*Math.sin(TILT)*Math.cos(s.az),0),u=MD[m]/3/1000*PR;
    out.push({m,alt:s.alt,b:(s.az/R-AZ0)/DAZ,beam:dni*ci*u,dif:dif*(1+Math.cos(TILT))/2*u})
  }
  return out
}
function horizon(T,x,y,out){
  const W=T.W,h=T.h,h0=h[y*W+x]+2;
  for(let a=0;a<NAZ;a++){
    const az=(AZ0+a*DAZ)*R,dx=-Math.sin(az),dy=Math.cos(az);let best=0;
    for(let r=1.5;;r*=1.06){const px=x+dx*r,py=y+dy*r,ix=px|0,iy=py|0;if(px<0||py<0||ix>=W-1||iy>=W-1||r>330)break;
      const fx=px-ix,fy=py-iy,k=iy*W+ix,z=(h[k]*(1-fx)+h[k+1]*fx)*(1-fy)+(h[k+W]*(1-fx)+h[k+W+1]*fx)*fy,d=r*T.m;
      const t=(z-h0-0.87*d*d/12742000)/d;if(t>best)best=t}
    out[a]=Math.atan(best)
  }
}
function cell(T,x,y,suns,H){
  horizon(T,x,y,H);let tot=0,lost=0,dt=0,dl=0;
  for(const s of suns){const b=Math.min(Math.max(s.b,0),NAZ-1),i=Math.min(b|0,NAZ-2),e=H[i]+(H[i+1]-H[i])*(b-i),f=s.beam+s.dif;tot+=f;if(s.m===11)dt+=f;
    if(s.alt<e){lost+=s.beam;if(s.m===11)dl+=s.beam}}
  const W=T.W,h=T.h,k=y*W+x,sl=Math.atan(Math.hypot(h[k+1]-h[k-1],h[k+W]-h[k-W])/(2*T.m))/R;
    return {
    units: tot - lost,
    totalEnergy: tot,
    lostEnergy: lost,
    loss: 100 * lost / tot,
    dec: 100 * dl / dt,
    slope: sl,
    height: h[k]
    };
}
async function analyse(p){
    bestMarkers.forEach(marker => marker.remove());
bestMarkers = [];
  const id=++run;picks=[];marks.forEach(m=>m.remove());marks=[];if(layer){layer.remove();layer=null}S=null;show();
  map.setView([p.lat,p.lon],14);say('Loading mountains and weather for '+p.name+' …');
  const [T,wx]=await Promise.all([heights(p.lat,p.lon),weather(p.lat,p.lon).catch(()=>null)]);if(id!==run)return;
  say('Calculating the sun for every point …');await new Promise(r=>setTimeout(r,30));
  const suns=sunList(p.lat,p.lon,wx),N=2*HALF+1,cells=[],H=new Float32Array(NAZ);
  for(let j=0;j<N;j++){for(let i=0;i<N;i++)cells.push(cell(T,T.cx-HALF+i,T.cy-HALF+j,suns,H));
    if(j%10===9){await new Promise(r=>setTimeout(r));if(id!==run)return}}
  const v=cells.map(c=>c.units).sort((a,b)=>a-b),lo=v[(v.length*.02)|0],hi=v[(v.length*.98)|0];
  const c=document.createElement('canvas');c.width=c.height=N;const g=c.getContext('2d'),im=g.createImageData(N,N);
  cells.forEach((q,k)=>{const t=Math.min(Math.max((q.units-lo)/Math.max(hi-lo,1),0),1),A=[192,57,43],B=[242,210,75],C=[46,158,79];
    const u=t<.5?A.map((a,i)=>a+(B[i]-a)*t*2):B.map((a,i)=>a+(C[i]-a)*(t*2-1)),col=q.slope>30?[120,120,120]:u;
    im.data.set([...col,q.slope>30?120:165],4*k)});
  g.putImageData(im,0,0);
  const X=T.ox+T.cx-HALF,Y=T.oy+T.cy-HALF;
  layer=L.imageOverlay(c.toDataURL(),[[yLat(Y+N),xLon(X)],[yLat(Y),xLon(X+N)]]).addTo(map);
  map.fitBounds(layer.getBounds());S={cells,N,X,Y,name:p.name};
  recommendBestLocation();  
  $('src').textContent=wx?`Sunshine: Open-Meteo weather records for ${wx.year}. Heights: AWS Terrain Tiles.`:'Weather records did not load, so this uses clear-sky sunshine. Units and income are too high. Shade is still calculated.';
  say(p.name+'. Tap two places to compare.');return S
}
function calculateSolarScore(cell, maxEnergy) {
    if (cell.slope > 30 || maxEnergy <= 0) return 0;

    const energyScore = (cell.units / maxEnergy) * 70;

    const slopeScore = (1 - cell.slope / 30) * 30;

    return energyScore + slopeScore;
}

function recommendBestLocation() {
    bestMarkers.forEach(marker => marker.remove());
    bestMarkers = [];

    if (!S) return;

    const eligible = S.cells
        .map((cell, index) => ({ cell, index }))
        .filter(({ cell }) =>
            Number.isFinite(cell.units) &&
            Number.isFinite(cell.slope) &&
            cell.units > 0 &&
            cell.slope >= 0 &&
            cell.slope <= 30
        );

    if (!eligible.length) return;

    const maxEnergy = Math.max(
        ...eligible.map(({ cell }) => cell.units)
    );

    const candidates = eligible.map(({ cell, index }) => {
        const i = index % S.N;
        const j = Math.floor(index / S.N);

        return {
            cell: cell,
            score: calculateSolarScore(cell, maxEnergy),
            lat: yLat(S.Y + j + 0.5),
            lon: xLon(S.X + i + 0.5)
        };
    });

    // Sort by suitability score
    candidates.sort((a, b) => b.score - a.score);

    const selected = [];

    // Select up to 3 locations at least 150m apart
    for (const candidate of candidates) {
        const farEnough = selected.every(place =>
            map.distance(
                [candidate.lat, candidate.lon],
                [place.lat, place.lon]
            ) >= 150
        );

        if (farEnough) {
            selected.push(candidate);
        }

        if (selected.length === 3) break;
    }

    const kw = +$('kw').value;

    // Add recommended locations to the map
    selected.forEach((place, index) => {
        const rank = index + 1;
        const best = place.cell;

        const marker = L.marker([
            place.lat,
            place.lon
        ]).addTo(map);

        marker.bindPopup(`
            <strong>Recommended Location ${rank}</strong><br>
            Suitability Score: ${place.score.toFixed(1)}/100<br>
            Annual Energy: ${Math.round(best.units * kw).toLocaleString('en-IN')} kWh<br>
            Slope: ${best.slope.toFixed(1)}°<br>
            Mountain Shade Loss: ${best.loss.toFixed(1)}%<br>
            Energy Without Shade: ${Math.round(best.totalEnergy * kw).toLocaleString('en-IN')} kWh<br>
            Annual Energy Lost: ${Math.round(best.lostEnergy * kw).toLocaleString('en-IN')} kWh<br>
            Annual Revenue Lost: ₹${Math.round(best.lostEnergy * kw * (+$('rate').value || 0)).toLocaleString('en-IN')}<br>
            Latitude: ${place.lat.toFixed(5)}<br>
            Longitude: ${place.lon.toFixed(5)}
        `);

        marker.bindTooltip(`Rank ${rank}`, {
            permanent: true,
            direction: "top"
        });

        bestMarkers.push(marker);
    });
}
function show(){
  if(!picks.length){$('out').innerHTML='<p>Tap two places on the coloured area to compare them.</p>';return}
  const kw=+$('kw').value,r=+$('rate').value||0,f=n=>Math.round(n).toLocaleString('en-IN');
  const row=(t,fn)=>`<tr><td>${t}</td>${picks.map(p=>`<td>${fn(p)}</td>`).join('')}</tr>`;
  let s=`<table><tr><th></th>${picks.map((_,i)=>`<th>Place ${'AB'[i]}</th>`).join('')}</tr>`+
   row('Energy without mountain shade', p => f(p.totalEnergy * kw) + ' kWh') +
row('Energy with mountain shade', p => f(p.units * kw) + ' kWh') +
row('Annual energy lost', p => f(p.lostEnergy * kw) + ' kWh') +
row('Annual revenue lost', p => '₹' + f(p.lostEnergy * kw * r))+row('Income per year',p=>'₹'+f(p.units*kw*r))+row('Lost to mountain shade',p=>p.loss.toFixed(1)+'%')+
   row('Lost in December',p=>p.dec.toFixed(0)+'%')+row('Slope',p=>p.slope.toFixed(0)+'°')+row('Height',p=>f(p.height)+' m')+'</table>';
  if(picks.length===2){const d=(picks[0].units-picks[1].units)*kw*r,w=d>=0?'A':'B';
    const near=Math.abs(d)<.01*picks[0].units*kw*r;
    s+=near?'<p><strong>Both places earn about the same.</strong></p>':`<p><strong>Place ${w} earns about ₹${f(Math.abs(d))} more each year.</strong></p>`;
    if(!near&&picks[w==='A'?0:1].slope>30)s+='<p class="err">But it is very steep, so building there would be hard.</p>'}
  $('out').innerHTML=s
}
map.on('click',e=>{if(!S)return;const i=Math.floor(lonX(e.latlng.lng)-S.X),j=Math.floor(latY(e.latlng.lat)-S.Y);
  if(i<0||j<0||i>=S.N||j>=S.N){say('Tap inside the coloured area.',1);return}
  if(picks.length===2){picks=[];marks.forEach(m=>m.remove());marks=[]}
  picks.push(S.cells[j*S.N+i]);marks.push(L.circleMarker(e.latlng,{radius:8,color:'#fff',weight:2,fillColor:'#17402f',fillOpacity:1}).addTo(map).bindTooltip('AB'[picks.length-1],{permanent:true}));say(S.name);show()});
$('kw').onchange = () => {
    show();
    recommendBestLocation();
};$('rate').oninput = () => {
    show();
    recommendBestLocation();
};
const go=async f=>{try{await analyse(await f())}catch(e){say(e.message||'Something went wrong.',1)}};
$('f').onsubmit=e=>{e.preventDefault();say('Searching …');go(()=>find($('q').value.trim()))};
$('here').onclick=()=>go(async()=>{const c=map.getCenter();return{lat:c.lat,lon:c.lng,name:'Chosen place'}});
