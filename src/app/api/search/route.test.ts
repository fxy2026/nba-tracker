import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const { snapshot } = vi.hoisted(()=>({snapshot:vi.fn()}));
vi.mock('@/lib/api',()=>({getPlayerIndexSnapshot:snapshot}));
import { GET } from './route';
const player={personId:202681,firstName:'Kyrie',lastName:'Irving',teamAbbr:'DAL',teamId:1,teamName:'Mavericks',teamCity:'Dallas',jersey:'11',position:'G',pts:null,reb:null,ast:null};
const archive={source:'bundled-archive',season:'2025-26',stale:true,retrievedAt:null};
beforeEach(()=>{vi.useFakeTimers();vi.clearAllMocks();snapshot.mockResolvedValue({players:[player],provenance:archive});});
afterEach(()=>vi.useRealTimers());
it.each(['q=Kyrie','id=202681'])('index metadata survives %s lookup without invented null stats',async(query)=>{
 const response=await GET(new Request(`https://site.test/api/search?${query}`));const json=await response.json();const row=Array.isArray(json.data)?json.data[0]:json.data;
 expect(row).toMatchObject({personId:202681,pts:null,reb:null,ast:null,indexProvenance:archive});expect(snapshot).toHaveBeenCalledTimes(1);
});
it.each([{source:'nba-cdn',season:'2026-27',stale:false,retrievedAt:'2026-10-01T12:00:00Z'},{source:'nba-cdn',season:null,stale:true,retrievedAt:null}])('source declared season preserved %j',async(provenance)=>{snapshot.mockResolvedValue({players:[{...player,pts:0,reb:0,ast:0}],provenance});const json=await(await GET(new Request('https://site.test/api/search?id=202681'))).json();expect(json.data).toMatchObject({pts:0,reb:0,ast:0,indexProvenance:provenance});});
it('curated career and iconic records keep their distinct scope without an index request',async()=>{
 const legend=await(await GET(new Request('https://site.test/api/search?id=893'))).json();expect(legend.data.isLegend).toBe(true);expect(legend.data.indexProvenance).toBeUndefined();
 const iconic=await(await GET(new Request('https://site.test/api/search?id=2544-2015'))).json();expect(iconic.data.isIconicSeason).toBe(true);expect(iconic.data.season).toBe('2015-16');expect(snapshot).not.toHaveBeenCalled();
});
it('missing lookup remains null and failure does not fabricate averages',async()=>{snapshot.mockRejectedValue(new Error('offline'));const json=await(await GET(new Request('https://site.test/api/search?id=202681'))).json();expect(json.data).toBeNull();});
it.each([
 ['Jokic','Nikola','Jokić',203999],['Jokić','Nikola','Jokić',203999],['  NIKOLA   JOKIC ','Nikola','Jokić',203999],['Jokic Nikola','Nikola','Jokić',203999],['约基奇','Nikola','Jokić',203999],['Joker','Nikola','Jokić',203999],
 ['Doncic','Luka','Dončić',1629029],['Schroder','Dennis','Schröder',203471],
])('accent-safe query %s preserves exact source name and ID',async(q,firstName,lastName,personId)=>{
 snapshot.mockResolvedValue({players:[{...player,personId,firstName,lastName}],provenance:archive});
 const json=await(await GET(new Request(`https://site.test/api/search?q=${encodeURIComponent(String(q))}`))).json();
 expect(json.data.find((p:{personId:number;isIconicSeason?:boolean})=>p.personId===personId&&!p.isIconicSeason)).toMatchObject({personId,firstName,lastName,indexProvenance:archive});
 expect(snapshot).toHaveBeenCalledTimes(1);
});
it('ASCII surname also finds curated seasons without rewriting their accented names',async()=>{
 snapshot.mockResolvedValue({players:[],provenance:archive});const json=await(await GET(new Request('https://site.test/api/search?q=Jokic'))).json();
 expect(json.data.some((p:{isIconicSeason?:boolean;lastName:string})=>p.isIconicSeason&&p.lastName==='Jokić')).toBe(true);
});

const search = (q: string) => GET(new Request(`https://site.test/api/search?${new URLSearchParams({ q })}`));

it.each([
  ['2015 LeBron', 2544, '2015-16', '2544-2015'],
  ['2017 Harden', 201935, '2017-18', '201935-2017'],
  ['1961 Wilt', 76375, '1961-62', '76375-1961'],
  ['1995 Jordan', 893, '1995-96', '893-1995'],
  ['2015 Curry', 201939, '2015-16', '201939-2015'],
  ['2016 Westbrook', 201566, '2016-17', '201566-2016'],
  ['2018 Kawhi', 202695, '2018-19', '202695-2018'],
  ['2019 LeBron', 2544, '2019-20', '2544-2019'],
  ['1987 Jordan', 893, '1987-88', '893-1987'],
  ['1993 Hakeem', 165, '1993-94', '165-1993'],
])('preset %s returns the curated player and proper season first', async (q, personId, season, iconicId) => {
  const response = await search(q);
  const { data } = await response.json();
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('public, s-maxage=60, stale-while-revalidate=300');
  expect(data[0]).toMatchObject({ personId, season, iconicId, isIconicSeason: true });
  expect(data.every((row: { personId: number; isIconicSeason?: boolean }) => row.personId === personId && row.isIconicSeason)).toBe(true);
  expect(snapshot).not.toHaveBeenCalled();
});

it.each([
  ['Curry 2015', ['201939-2015', '201939-2014']],
  ['2015-16 Curry', ['201939-2015']],
  ['cUrRy 2014-15', ['201939-2014']],
  ['2015  CHEF CURRY', ['201939-2015', '201939-2014']],
  ['2015库里', ['201939-2015', '201939-2014']],
  ['库里2015-16', ['201939-2015']],
  ['2015-16库里', ['201939-2015']],
  ['2016 KÍNG JAMES', ['2544-2015']],
  ['2016  詹姆斯', ['2544-2015']],
  ['Jokić Nikola 2022', ['203999-2022', '203999-2021']],
  ['2022 Jokic', ['203999-2022', '203999-2021']],
  ['2023-24 SGA', ['1628983-2023']],
  ['2022 约基奇 哈登', []],
  ['2015 Kyrie', []],
  ['2015-17 Curry', []],
  ['2015 Curry Harden', []],
  ['2015 Kawhi Curry', []],
  ['2015-16 LEbrOn Curry', []],
  ['2015库里哈登', []],
  ['2015 魔术', []],
])('qualified query %s returns only matching local campaigns in order', async (q, ids) => {
  snapshot.mockRejectedValue(new Error('offline'));
  const response = await search(q);
  const { data } = await response.json();
  expect(response.status).toBe(200);
  expect(data.map((row: { iconicId?: string }) => row.iconicId)).toEqual(ids);
  expect(snapshot).not.toHaveBeenCalled();
});

it.each(['2015', '2015-16', 'Curry', 'Kyrie', '独行侠', 'Dallas', 'DAL'])('unqualified query %s keeps its existing index path', async (q) => {
  const response = await search(q);
  const { data } = await response.json();
  expect(response.status).toBe(200);
  expect(data.length).toBeGreaterThan(0);
  expect(snapshot).toHaveBeenCalledTimes(1);
});

it('an active lookup retains precedence when id and season-qualified name coexist', async () => {
  const response = await GET(new Request('https://site.test/api/search?id=202681&q=2015+Curry'));
  const { data } = await response.json();
  expect(data).toMatchObject({ personId: 202681, indexProvenance: archive });
  expect(snapshot).toHaveBeenCalledTimes(1);
});

it('the qualified name uses the same curated payload as the selected legacy URL', async () => {
  const { data: [curry] } = await (await search('2015-16 Curry')).json();
  const response = await GET(new Request('https://site.test/api/search?id=201939-2015'));
  expect(curry).toEqual((await response.json()).data);
  expect(response.headers.get('Cache-Control')).toBe('public, s-maxage=3600, stale-while-revalidate=86400');
  expect(snapshot).not.toHaveBeenCalled();
});

it('ordinary search still reports an index failure without caching it', async () => {
  snapshot.mockRejectedValue(new Error('offline'));
  const response = await search('Curry');
  expect(response.status).toBe(500);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ error: 'Search failed' });
});

it.each([
  ['2015–16 Curry', ['201939-2015']],
  ['2015-2016 Curry', ['201939-2015']],
  ['2015–16 Harden', []],
  ['2015LeBron', ['2544-2015']],
  ['Curry2015', ['201939-2015', '201939-2014']],
  ['2015—16Curry', ['201939-2015']],
  ['Curry2015/2016', ['201939-2015']],
  ['2015 / 16 Curry', ['201939-2015']],
  ['Curry 2015 – 2016', ['201939-2015']],
  ['Iverson 1999–00', []],
  ['Shaq 1999–00', ['406-1999']],
  ['1999/2000Shaq', ['406-1999']],
  ['Shaq 1999/1900', []],
  ['2000/01 Iverson', ['947-2000']],
  ['2000/2001艾弗森', ['947-2000']],
  ['2015–17 Curry', []],
  ['Curry 2015-2017', []],
  ['2015/016 Curry', []],
  ['2015/2016/17 Curry', []],
  ['2015– Curry', []],
  ['Curry 20150', []],
  ['2015-16 Curry 2014-15', []],
])('season spelling %s cannot broaden the requested player and season', async (q, ids) => {
  snapshot.mockResolvedValue({ players: [], provenance: archive });
  const response = await search(q);
  expect(response.status).toBe(200);
  expect((await response.json()).data.map((row: { iconicId?: string }) => row.iconicId)).toEqual(ids);
  expect(snapshot).not.toHaveBeenCalled();
});

it.each(['2015–16', '2015/2016', '2015-2016'])('bare season spelling %s still uses the legacy index', async (q) => {
  expect((await search(q)).status).toBe(200);
  expect(snapshot).toHaveBeenCalledTimes(1);
});
