'use strict';

// The map uses only public catalog sites and the town point. No device position.
const regionalMap=(()=>{
  const geography=typeof document==='undefined'?null:document.currentScript?.dataset.geography;
  const sites=[
    ['Ecowitt',40.11248,-104.93664,null],
    ['Erie Municipal',40.01169,-105.05033,1550],
    ['Vance Brand',40.16115,-105.16042,1536],
    ['Denver International',39.84658,-104.65622,1647],
    ['Fort Lupton',40.0011,-104.8490,1541],
    ['Peckham',40.3125,-104.7270,1433],
  ];
  const thermal=['#394988','#25649a','#107570','#6a7219','#b44d15','#9e2e39'];
  const winds=['#456663','#146f70','#3c5995','#70569a','#9b3d34','#7d213d'];
  const fields={
    temperature_f:['Temperature','°F',[20,32,50,70,90],thermal],
    wind_mph:['Wind speed',' mph',[1,5,10,20,30],winds],
    wind_direction_deg:['Wind direction','°',[],['#224c8a','#426d8a','#106a68','#4f741d','#ac561c','#943a47','#824374','#5d4e8f']],
    humidity_pct:['Humidity','%',[20,40,60,80,90],['#944316','#8f6328','#526c39','#007668','#226897','#384484']],
    dew_point_f:['Dew point','°F',[10,30,45,55,65],['#89402e','#865426','#74671d','#297154','#006c88','#3e4585']],
    gust_mph:['Wind gust',' mph',[5,10,20,30,40],winds],
  };
  const direction='wind_direction_deg', finite=Number.isFinite;
  const rad=Math.PI/180;
  const north=lat=>Math.asinh(Math.tan(lat*rad));
  const origin=[-105*rad*6378137,north(40)*6378137];
  const project=(lat,lon)=>[(lon+105)*rad*63781.37,(north(40)-north(lat))*63781.37];
  function distance(lat,lon) {
    const [,y,x]=sites[0];
    const a=Math.sin((lat-y)*rad/2)**2+Math.cos(lat*rad)*Math.cos(y*rad)*Math.sin((lon-x)*rad/2)**2;
    return 12742*Math.asin(Math.sqrt(a));
  }
  const home=[60,-120,1470];
  function extent([cx,cy,w]) {
    // Local units are 100 projected metres east/south. WMS takes metres west,south,east,north.
    const h=w*.75, x=cx-w/2, y=cy-h/2;
    const bbox=[origin[0]+100*x,origin[1]-100*(y+h),origin[0]+100*(x+w),origin[1]-100*y]
      .map(n=>n.toFixed(2)).join(',');
    const latitude=Math.atan(Math.sinh((origin[1]-cy*100)/6378137));
    return {x,y,w,h,bbox,km:w*Math.cos(latitude)/10};
  }
  const state={view:home,field:'temperature_f',site:0,step:96,playing:false,delay:1000,radar:false};
  const el=id=>byId('map-'+id);
  const clamp=(x,a,b)=>Math.min(b,Math.max(a,x));
  const mt=new Intl.DateTimeFormat('en-US',{timeZone:'America/Denver',month:'short',day:'numeric',
    hour:'numeric',minute:'2-digit',timeZoneName:'short'});
  const stamp=at=>mt.format(at*1000);
  const directionName=v=>compassPoint(v)+' '+Math.round(v)+'°';
  const ageText=(at,t)=>Math.floor((at-t)/60)+' min old';
  function prepare(status) {
    const extra=status.observatory;
    return sites.map(([name,lat,lon,elevation],i)=>{
      const site=extra?.stations?.find(s=>s.name===name);
      const rows=i?(site?.points || []).map(p=>{
        const row={observed_at:p[0]};
        extra.fields.forEach((key,k)=>{if (fields[key]) row[key]=p[k+2];});
        return row;
      }):status.history || [];
      return {name,i,elevation,hourly:site?.network==='CoAgMET',xy:project(lat,lon),distance:distance(lat,lon),
        reports:rows.filter(r=>finite(r.observed_at)).sort((a,b)=>a.observed_at-b.observed_at)};
    });
  }
  function atOrBefore(reports,t) {
    let lo=0, hi=reports.length;
    while (lo<hi) {
      const mid=(lo+hi)>>1;
      if (reports[mid].observed_at<=t) lo=mid+1;
      else hi=mid;
    }
    return lo-1;
  }
  function readings(series,at,field) {
    const local=series[0].reports;
    return series.map(site=>{
      const {reports,i}=site;
      const row=reports[atOrBefore(reports,at)], t=row?.observed_at;
      const reported=key=>{
        if (!row || !finite(row[key])) return null;
        if (i || key==='temperature_f') return t;
        // The exporter elides equal wind and humidity clocks. Never infer a gust time.
        const time=key==='gust_mph'?row.gust_mph_at:key===direction?row.wind_direction_deg_at:
          key==='wind_mph'?(row.wind_at??t):(row.humidity_at??t);
        if (!finite(time) || time>at || Math.abs(time-t)>720) return null;
        return key==='dew_point_f'?Math.max(t,time):time;
      };
      const get=key=>reported(key)==null?null:row[key];
      const wind=get('wind_mph'), from=wind===0?null:get(direction);
      const calm=field===direction && wind===0;
      const time=calm?reported('wind_mph'):reported(field);
      const v=field===direction?from:get(field);
      const stale=finite(time) && at-time>(i?7200:1200);
      const temp=get('temperature_f');
      let delta=null, paired;
      if (i && !site.hourly && finite(temp) && at-t<=7200) {
        const j=atOrBefore(local,t);
        paired=[local[j],local[j+1]].filter(r=>r && r.observed_at<=at &&
          finite(r.temperature_f) && Math.abs(r.observed_at-t)<=720)
          .sort((a,b)=>Math.abs(a.observed_at-t)-Math.abs(b.observed_at-t))[0];
        if (paired) delta=temp-paired.temperature_f;
      }
      return {...site,t,time,v,stale,wind,from,calm,delta,paired,temp,humidity:get('humidity_pct'),
        dew:get('dew_point_f'),gust:get('gust_mph'),recovered:!!row?.recovered,
        arrow:finite(from) && wind>0 && at-Math.min(reported(direction),reported('wind_mph'))<=(i?7200:1200)};
    });
  }
  function color(v,field) {
    const [,,steps,palette]=fields[field];
    return palette[field===direction?Math.round(v/45)%8:steps.filter(n=>v>=n).length];
  }
  function describe(row) {
    const {v,stale,calm,from,wind}=row, field=state.field;
    const number=calm?'Calm':!finite(v)?'Unavailable':field===direction?directionName(v):
      value(v,field==='humidity_pct'?0:1)+fields[field][1];
    const text=field==='wind_mph' && wind===0?'Calm · 0 mph':
      field==='wind_mph' && finite(from)?number+' from '+compassPoint(from):
      field===direction && wind>0?number+' · '+value(wind)+' mph':number;
    return {number,text,fill:stale?'#565d62':calm?'#496964':finite(v)?color(v,field):'#faf8eb'};
  }
  function chip(hex,label) {
    const item=elt('span',null,'map-chip');
    const mark=svg('svg',{width:14,height:14,'aria-hidden':true});
    mark.append(svg('rect',{width:14,height:14,rx:3,fill:hex}));
    item.append(mark,label);
    return item;
  }
  function legend() {
    const [name,unit,steps,palette]=fields[state.field];
    const labels=state.field===direction?['N','NE','E','SE','S','SW','W','NW']:
      ['<'+steps[0],...steps.map(n=>n+'+')];
    el('scale').replaceChildren(elt('b',state.field===direction?'Wind from':name+' · '+unit.trim()),
      ...palette.map((hex,i)=>chip(hex,labels[i])));
    el('hint').textContent='Arrows point toward the wind source. Dashed rings mean stale. An open circle means unavailable.';
  }

  // Geography, labels and the radar image have independent lifetimes.
  let land,landRequest,landFailed=false,baseKey,pins,overlay,anchors=[];
  function loadLand() {
    if (land || landRequest) return;
    landRequest=fetch(geography,{credentials:'omit'}).then(r=>{
      if (!r.ok) throw Error();
      return r.json();
    }).then(data=>{
      land=data;
      baseKey=null;
      if (!byId('comparison').hidden) render();
    }).catch(()=>{
      landFailed=true;
      el('extent').textContent='Geographic context unavailable. Station positions still use the public catalog.';
    });
  }
  function move(action) {
    let [cx,cy,w]=state.view;
    if (action==='in' || action==='out') w=clamp(Math.round(w*(action==='in'?.7:1/.7)),275,2050);
    if (action==='west' || action==='east') cx+=w*(action==='east'?.23:-.23);
    if (action==='north' || action==='south') cy+=w*(action==='south'?.18:-.18);
    const constrain=(x,y)=>[clamp(x,-1030+w/2,1070-w/2),clamp(y,-1310+w*.375,1010-w*.375),w];
    state.view=action==='reset'?home:constrain(cx,cy);
    render();
    if (action==='reset') announceChange('Full regional view restored.');
  }
  function drawBase(view,width,series) {
    const k=width/view.w, h=width*.75, compact=width<600;
    const plot=svg('svg',{viewBox:'0 0 '+width+' '+h,role:'group','aria-label':'Front Range stations. North is up.'});
    const xy=([x,y])=>[(x-view.x)*k,(y-view.y)*k];
    const geo=()=>svg('g',{transform:'scale('+k+') translate('+(-view.x)+' '+(-view.y)+')'});
    const terrain=geo(), roads=geo();
    overlay=svg('g',{'aria-hidden':true});
    plot.append(svg('rect',{x:0,y:0,width,height:h,fill:'#f3ecd7'}),terrain,overlay,roads);
    const labels=svg('g',{'aria-hidden':true});
    pins=svg('g',{id:'map-pins'});
    plot.append(labels,pins);
    const reserved=[];
    const free=(x,y,w,b)=>x>=2 && y>=2 && x+w<=width-2 && y+b<=h-2 &&
      reserved.every(([a,c,d,e])=>x+w<a || a+d<x || y+b<c || c+e<y);
    const northLabel=svg('text',{x:10,y:19,class:'map-label'},'N ↑');
    const km=[1,2,5,10,20,25].filter(n=>n*width/view.km<width*.25).at(-1)||1;
    const scale=km*width/view.km;
    labels.append(northLabel,svg('path',{d:'M10 '+(h-12)+'v4h'+scale+'v-4',stroke:'#123e3d',fill:'none','stroke-width':2}),
      svg('text',{x:10,y:h-16,class:'map-label'},km+' km'));
    reserved.push([0,0,38,27],[0,h-33,Math.max(55,scale+10),33]);
    anchors=[];
    const radius=compact?13:15;
    for (const s of series) {
      const [x,y]=xy(s.xy);
      if (x<0 || y<0 || x>width || y>h) continue;
      let cx=clamp(x,22,width-22),cy=clamp(y,22,h-22);
      const pad=radius+4;
      const choices=[];
      for (let a=-3;a<=3;a++) for (let b=-3;b<=3;b++) {
        const u=cx+a*pad,v=cy+b*pad;
        if (free(u-pad,v-pad,2*pad,2*pad)) choices.push([u,v]);
      }
      if (choices.length) [cx,cy]=choices.sort(([a,b],[c,d])=>Math.hypot(a-x,b-y)-Math.hypot(c-x,d-y))[0];
      if (x!==cx || y!==cy) labels.append(svg('line',{x1:x,y1:y,x2:cx,y2:cy,stroke:'#112f34','stroke-width':1.5}),
        svg('circle',{cx:x,cy:y,r:3,fill:'#112f34'}));
      reserved.push([cx-pad,cy-pad,2*pad,2*pad]);
      anchors.push({i:s.i,x,y,cx,cy,radius});
    }
    function label(text,x,y,cls,widthHint) {
      const w=widthHint || text.length*7.4+8;
      if (!free(x-w/2,y-11,w,22)) return false;
      reserved.push([x-w/2,y-11,w,22]);
      if (cls==='road-badge') labels.append(svg('rect',{x:x-w/2+1,y:y-9,width:w-2,height:18,rx:5,fill:'#fffaf0',stroke:'#936f45'}));
      labels.append(svg('text',{x,y:y+4,'text-anchor':'middle',class:cls},text));
      return true;
    }
    // Reserve space for Firestone and key towns before optional road and value labels.
    function town([name,x,y]) {
      const [u,v]=xy([x,y]);
      if (u<0 || u>width || v<0 || v>h) return;
      if (label(name,u,v,'map-label')) return;
      if (name==='Firestone' || name==='Longmont' || name==='Boulder') {
        for (const [dx,dy] of [[0,-34],[0,34],[61,0],[-61,0],[52,-26]]) {
          if (label(name,u+dx,v+dy,'map-label')) return;
        }
      }
    }
    town(['Firestone',...series[0].xy]);
    land?.towns.slice(0,7).forEach(town);
    for (const a of anchors) {
      if (compact) continue;
      for (const dy of [-37,37]) {
        if (!free(a.cx-51,a.cy+dy-11,102,22)) continue;
        reserved.push([a.cx-51,a.cy+dy-11,102,22]);
        a.labelY=a.cy+dy+4;
        break;
      }
    }
    if (land) {
      const tints=['#e6e9cc','#d4e1c2','#bcd5b8','#9fbeaf','#98adb0','#d3dede'];
      land.terrain.forEach(([,d],i)=>terrain.append(svg('path',{d,'fill-rule':'evenodd',fill:tints[i]})));
      roads.append(svg('path',{d:land.counties,stroke:'#746d67','stroke-dasharray':'5 5','stroke-width':1/k,opacity:.68,fill:'none'}));
      for (const [route,,d] of [...land.routes].reverse()) {
        const major=route.startsWith('I-');
        roads.append(svg('path',{d,fill:'none',stroke:major?'#bb8743':'#fffdf3','stroke-width':(major?2.6:1.6)/k,'stroke-linecap':'round'}));
      }
      for (const [route,p] of land.routes) {
        if (!route.startsWith('I-') && (compact || view.w>1500)) continue;
        label(route,...xy(p),'road-badge');
      }
      if (!compact || view.w<950) land.towns.slice(7).forEach(town);
      if (!compact) label('FRONT RANGE',...xy([-508,-125]),'range-label',134);
    }
    el('canvas').replaceChildren(plot);
    if (!landFailed) el('extent').textContent='North ↑ · '+Math.round(view.km)+' km across';
  }

  function choose(i) {
    state.site=i;
    el('station').value=sites[i][0];
    if (!anchors.some(a=>a.i===i)) {
      const [,lat,lon]=sites[i];
      const [x,y]=project(lat,lon);
      const w=state.view[2];
      state.view=[clamp(x,-1030+w/2,1070-w/2),clamp(y,-1310+w*.375,1010-w*.375),w];
    }
    render();
  }
  function windArrow(row,cx,cy,radius) {
    if (!row.arrow) return null;
    // The first vertex is the tip, due north. Positive SVG rotation is clockwise
    // in this north-up view, so a wind-from bearing needs no 180° reversal.
    return {d:'M '+cx+' '+(cy-radius-13)+' l -6 10 h12 Z',
      transform:'rotate('+(row.from%360)+' '+cx+' '+cy+')'};
  }
  function drawStations(rows,at) {
    const active=document.activeElement;
    const focused=active?.id?.startsWith('marker-')?active.id:null;
    pins.replaceChildren();
    for (const row of rows) {
      const {fill,number,text}=describe(row);
      const {i,stale,name,v,calm,time,t}=row;
      const age=finite(time??t)?ageText(at,time??t):'No observation';
      const timeLabel=(stale?'Stale · ':'')+age;
      const button=byId('map-key-'+i);
      button.setAttribute('aria-pressed',String(state.site===i));
      button.querySelector('span').textContent=text;
      button.querySelector('small').textContent=timeLabel;
      const badge=button.querySelector('i');
      badge.style.backgroundColor=fill;
      badge.classList.toggle('empty',!finite(v) && !calm);
      button.classList.toggle('old',!!stale);
      const a=anchors.find(p=>p.i===i);
      if (!a) continue;
      const {cx,cy,radius:r,labelY}=a;
      const group=svg('g',{id:'marker-'+i,role:'button',tabindex:0,'aria-pressed':state.site===i,
        'aria-label':name+(i===0?' · approximate town center':'')+' · '+text+' · '+timeLabel,
        'data-east':a.x,'data-south':a.y,class:'map-marker'});
      if (state.site===i) group.append(svg('circle',{cx,cy,r:r+3,fill:'none',stroke:'#132f34','stroke-width':3}));
      group.append(svg('circle',{cx,cy,r:r+1,fill:'#fffaf1',stroke:'#213e43','stroke-width':1}),
        svg('circle',{cx,cy,r:r-1,fill,stroke:stale?'#fff':'none','stroke-width':3,'stroke-dasharray':'4 3'}),
        svg('text',{x:cx,y:cy+5,'text-anchor':'middle','font-size':14,'font-weight':700,fill:finite(v)||calm?'white':'#1b3537'},i+1));
      const arrow=windArrow(row,cx,cy,r);
      if (arrow) group.append(svg('path',{...arrow,fill:'#132f34',stroke:'#fff8e8'}));
      if (labelY) group.append(svg('text',{x:cx,y:labelY,class:'map-label','text-anchor':'middle'},
        stale?'Stale':number));
      group.onclick=()=>choose(i);
      group.onkeydown=e=>{if (['Enter',' '].includes(e.key)) {e.preventDefault();choose(i);}};
      pins.append(group);
    }
    if (focused) (byId(focused)||el('station')).focus({preventScroll:true});
    const row=rows[state.site], {wind,from}=row;
    const amount=(v,u)=>finite(v)?value(v)+u:'Unavailable';
    const speed=wind===0?'Calm':(finite(wind)?value(wind)+' mph':'Speed unavailable')+
      (finite(from)?' from '+directionName(from):' · direction unavailable');
    const detail=el('detail');
    detail.setAttribute('aria-live',state.playing?'off':'polite');
    const site=row.i?value(row.distance)+' km from Firestone · '+row.elevation.toLocaleString('en-US')+' m elevation':'Approximate town marker';
    detail.replaceChildren(elt('h3',row.name),elt('p',site,'guide'));
    if (!finite(row.t)) return detail.append(elt('p','No observation at or before this time.'));
    const report=(row.recovered?'Recovered · ':'')+'Observed '+stamp(row.t);
    const delay=row.time && row.time!==row.t?' · '+fields[state.field][0]+' at '+stamp(row.time):'';
    detail.append(elt('p',report+delay,'guide'));
    const dl=elt('dl');
    for (const [label,text] of [['Temperature',amount(row.temp,'°F')],['Humidity',amount(row.humidity,'%')],
      ['Dew point',amount(row.dew,'°F')],['Wind',speed],['Gust',amount(row.gust,' mph')]]) {
      dl.append(elt('dt',label),elt('dd',text));
    }
    detail.append(dl);
    if (row.hourly) detail.append(elt('p','CoAgMET hourly averages are not paired with individual Ecowitt readings.','guide'));
    else if (row.i) detail.append(elt('p',finite(row.delta)?
      signed(row.delta)+'°F vs Ecowitt at '+stamp(row.paired.observed_at):'No eligible temperature match with Ecowitt.','guide'));
  }

  // Latest and archive are different products. Never let one stand in for the other.
  const noaa='https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows';
  const iem='https://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0q-t.cgi';
  const layers=['conus_bref_qcd','nexrad-n0q-wmst'];
  const scans=new Map(),retryAt=[0,0];
  let cacheSize=0;
  let latest,checked=0,pending,shown,requested,requestNumber=0,debounce;
  const status=()=>byId('radar-status');
  const loadButton=()=>byId('radar-load');
  function notice(text) {
    status().setAttribute('aria-live',state.playing?'off':'polite');
    if (status().textContent!==text) status().textContent=text;
    const caption=byId('radar-caption');
    const message=state.radar?text+(shown?' · Echoes aloft only. Blank areas can lack coverage.':''):'';
    if (caption.textContent!==message) caption.textContent=message;
  }
  function latestTime(xml,now) {
    const document=new DOMParser().parseFromString(xml,'application/xml');
    const layer=[...document.getElementsByTagNameNS('*','Layer')].find(n=>
      [...n.children].some(c=>c.localName==='Name' && c.textContent.trim()===layers[0]));
    const axis=layer && [...layer.children].find(c=>c.localName==='Dimension' && c.getAttribute('name')==='time');
    const raw=axis?.getAttribute('default'),time=Date.parse(raw)/1000;
    const listed=axis?.textContent.trim().split(',').some(s=>Date.parse(s.trim())/1000===time);
    if (!listed || !finite(time) || time>now+180 || now-time>=7200) throw Error('Missing or stale NOAA time axis');
    return time;
  }
  async function request(url,signal,source) {
    const response=await fetch(url,{mode:'cors',credentials:'omit',referrerPolicy:'no-referrer',signal,cache:'no-store'});
    if (!response.ok) {
      const delay=response.headers.get('Retry-After');
      retryAt[source]=Math.max(nowSeconds()+60,Number(delay)?nowSeconds()+Number(delay):Date.parse(delay)/1000||0);
      throw Error('Service unavailable');
    }
    return response;
  }
  function mapUrl(source,time,bbox) {
    const params=new URLSearchParams({service:'WMS',version:'1.1.1',request:'GetMap',layers:layers[source],
      styles:'',srs:'EPSG:3857',bbox,width:'800',height:'600',format:'image/png',transparent:'true',
      time:new Date(time*1000).toISOString().replace('.000Z','Z')});
    return (source?iem:noaa)+'?'+params;
  }
  async function scanImage(url,signal,source) {
    const cached=scans.get(url);
    if (cached) {
      scans.delete(url);
      scans.set(url,cached);
      return cached.href;
    }
    const response=await request(url,signal,source);
    const blob=await response.blob();
    if (blob.type!=='image/png' || blob.size>3000000) throw Error('Unexpected radar response');
    const bitmap=await createImageBitmap(blob);
    const valid=bitmap.width===800 && bitmap.height===600;
    bitmap.close();
    if (!valid || signal.aborted) throw Error('Invalid map size');
    const href=URL.createObjectURL(blob);
    scans.set(url,{href,bytes:blob.size});
    cacheSize+=blob.size;
    // Retain up to one day of quarter-hour frames. Limit encoded image storage as well.
    while (scans.size>97 || cacheSize>8000000) {
      const [key,oldest]=scans.entries().next().value;
      URL.revokeObjectURL(oldest.href);
      cacheSize-=oldest.bytes;
      scans.delete(key);
    }
    return href;
  }
  function removeScan() {
    shown=null;
    overlay?.replaceChildren();
    byId('radar-legend').replaceChildren();
  }
  function radarLabel() {
    if (!shown) return;
    const {source,time}=shown;
    const age=nowSeconds()-time;
    const text=source?'Iowa State archive · '+stamp(time)+' · 5-minute mosaic':
      'NOAA/NWS · '+stamp(time)+' · '+(age<0?'device clock behind':ageText(nowSeconds(),time))+
      (age>=900?' · Delayed scan':'');
    notice(text);
  }
  function mount(scan) {
    const {source,href,time}=scan;
    const image=svg('image',{href,width:'100%',height:'100%',preserveAspectRatio:'none'});
    image.onerror=()=>{
      if (shown===scan) unavailable(source);
    };
    overlay.replaceChildren(image);
    shown=scan;
    radarLabel();
    // IEM archive PNG palette (index 64 + 2*dBZ) and NWS conus_bref_qcd GetLegendGraphic.
    const shades=source?['#949bb5','#4361a2','#4bd690','#0b880f','#ead204','#ff0000','#fff5ff','#ac00fc']:
      ['#7b88ae','#5085b7','#30d65b','#0a730c','#f4ca17','#d00808','#f1b9fd','#8200e7'];
    byId('radar-legend').replaceChildren(elt('b','Echo strength · example colors in dBZ'),
      ...shades.map((hex,i)=>chip(hex,String(i*10))),
      elt('p',source?'NEXRAD base reflectivity · IEM N0Q composite. Individual radar reports can precede the mosaic by up to 15 minutes.':
        'NOAA/NWS quality-controlled base reflectivity · 1 km mosaic.','guide'));
  }
  function unavailable(source) {
    removeScan();
    retryAt[source]=Math.max(retryAt[source],nowSeconds()+60);
    notice((source?'Archived radar unavailable for this frame.':'A recent NOAA scan could not be loaded.')+
      ' No conclusion about precipitation. Wait at least one minute before retrying.');
    if (state.playing) pause();
  }
  function cancelPending() {
    requestNumber++;
    clearTimeout(debounce);
    pending?.abort();
    pending=null;
    requested=null;
    loadButton().disabled=false;
  }
  function updateRadar(at,view,force=false) {
    const source=state.frozen?1:0;
    const target=source?Math.floor(at/300)*300:0;
    const key=[source,view.bbox,target].join('/');
    loadButton().textContent=source?'Load replay radar':state.radar?'Refresh NOAA scan':'Load latest NWS radar';
    if (!state.radar) {
      if (requested) cancelPending();
      if (shown) removeScan();
      notice('Radar is off.');
      return;
    }
    if (shown?.key===key && !force && (source || (nowSeconds()-checked<120 && nowSeconds()-shown.time<7200))) {
      if (!overlay.childElementCount) mount(shown);
      else radarLabel();
      return;
    }
    if (requested===key) return;
    cancelPending();
    if (shown && (shown.key!==key || nowSeconds()-shown.time>=7200)) removeScan();
    if (nowSeconds()<retryAt[source]) {
      if (state.playing) pause();
      notice('Radar temporarily unavailable. No precipitation conclusion. Retry after '+stamp(retryAt[source])+'.');
      return;
    }
    requested=key;
    const token=requestNumber;
    notice(source?'Checking the archived mosaic for '+stamp(target)+'…':'Checking the latest NOAA scan…');
    loadButton().disabled=true;
    async function load() {
      const controller=new AbortController();
      pending=controller;
      const timeout=setTimeout(()=>controller.abort(),15000);
      try {
        if (!source && (!latest || nowSeconds()-checked>=120)) {
          const res=await request(noaa+'?service=WMS&version=1.3.0&request=GetCapabilities',controller.signal,0);
          const time=latestTime(await res.text(),nowSeconds());
          if (token!==requestNumber) return;
          latest=time;
          checked=nowSeconds();
        }
        const time=source?target:latest;
        if (!source && nowSeconds()-time>=7200) throw Error('Expired scan');
        if (shown?.key===key && shown.time===time && overlay.childElementCount) {
          radarLabel();
          return;
        }
        const href=await scanImage(mapUrl(source,time,view.bbox),controller.signal,source);
        if (token===requestNumber) mount({key,source,href,time});
      } catch {
        if (token===requestNumber) unavailable(source);
      } finally {
        clearTimeout(timeout);
        if (token===requestNumber) {
          requested=null;
          pending=null;
          loadButton().disabled=false;
          schedule();
        }
      }
    }
    if (state.playing || force) load();
    else debounce=setTimeout(load,220);
  }

  let timer,lastStatus,series,frameKey;
  function pause() {
    clearTimeout(timer);
    state.playing=false;
    el('play').textContent='Play 24 hours';
    el('detail').setAttribute('aria-live','polite');
  }
  function schedule() {
    clearTimeout(timer);
    if (!state.playing || requested) return;
    timer=setTimeout(()=>{
      state.step++;
      if (state.step>=96) pause();
      render();
      schedule();
    },state.radar?state.delay*2:state.delay);
  }
  function freeze() {
    if (!state.frozen) state.frozen={end:Math.min(nowSeconds(),currentStatus.published_at),series};
  }
  function render(forceRadar=false) {
    if (!currentStatus || byId('comparison').hidden) return;
    if (lastStatus!==currentStatus) {
      series=prepare(currentStatus);
      lastStatus=currentStatus;
    }
    const end=state.frozen?.end??Math.min(nowSeconds(),currentStatus.published_at);
    const at=end-(96-state.step)*900;
    const active=state.frozen?.series || series;
    const width=el('canvas').clientWidth;
    if (!width) return;
    const view=extent(state.view);
    loadLand();
    const base=width+'/'+view.bbox;
    const redraw=base!==baseKey;
    if (redraw) {
      drawBase(view,width,active);
      baseKey=base;
    }
    const age=state.frozen?at:nowSeconds();
    const label=(state.frozen?'Replay · ':age-at>1200?'Stale snapshot · ':'Latest snapshot · ')+stamp(at);
    el('slider').value=state.step;
    el('slider').setAttribute('aria-valuetext',label);
    el('time').textContent=label;
    el('start').textContent=stamp(end-86400);
    el('end').textContent=stamp(end);
    byId('replay-note').textContent='15 minutes per step.'+
      (state.frozen?' Replay stays on this day until you select Latest readings.':'')+
      (state.radar?' Radar waits for each mosaic. One step takes 2 seconds at 1×, plus loading.':'');
    const key=[at,Math.floor(age/60),state.site,state.field].join('/');
    if (redraw || key!==frameKey || state.drawn!==active) {
      drawStations(readings(active,age,state.field),age);
      frameKey=key;
      state.drawn=active;
    }
    updateRadar(at,view,forceRadar);
  }
  function setup() {
    for (const [id,[name,unit]] of Object.entries(fields))
      el('field').add(new Option(name+' · '+unit.trim(),id));
    el('field').onchange=()=>{state.field=el('field').value;legend();render();};
    legend();
    sites.forEach(([name],i)=>{
      el('station').add(new Option(name,name));
      const button=elt('button');
      button.id='map-key-'+i;
      button.type='button';
      button.onclick=()=>choose(i);
      const badge=elt('i',i+1);
      badge.setAttribute('aria-hidden','true');
      button.append(badge,elt('b',name),elt('span','Waiting for data'),elt('small'));
      el('key').append(button);
    });
    el('station').onchange=()=>choose(el('station').selectedIndex);
    for (const btn of document.querySelectorAll('[data-move]')) btn.onclick=()=>move(btn.dataset.move);
    el('slider').oninput=()=>{
      if (!currentStatus) return;
      pause();
      state.step=Number(el('slider').value);
      if (state.step===96) state.frozen=null;
      else freeze();
      render();
    };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) el('speed').value='2000';
    state.delay=Number(el('speed').value);
    el('speed').onchange=()=>{state.delay=Number(el('speed').value);schedule();};
    el('play').onclick=()=>{
      if (!currentStatus) return;
      if (state.playing) return pause();
      freeze();
      if (state.step>=96) state.step=0;
      state.playing=true;
      el('play').textContent='Pause replay';
      el('detail').setAttribute('aria-live','off');
      render();
      schedule();
    };
    el('latest').onclick=()=>{
      pause();
      state.step=96;
      state.frozen=null;
      render();
    };
    const toggle=byId('radar-toggle');
    toggle.onchange=()=>{
      state.radar=toggle.checked;
      render(true);
      schedule();
    };
    loadButton().onclick=()=>{
      toggle.checked=state.radar=true;
      render(true);
      schedule();
    };
    document.addEventListener('visibilitychange',()=>{if (document.hidden) pause();});
  }
  return {setup,render,pause,project,extent,prepare,readings,windArrow,mapUrl,color,sites};
})();
if (typeof module!=='undefined') module.exports=regionalMap;
