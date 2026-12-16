jest.mock('../../src/middleware/auth',()=>({authenticate:(req,res,next)=>{if(req.headers['x-synthetic-auth']!=='yes')return res.sendStatus(401);req.user={id:'synthetic-owner'};next();}}));
jest.mock('../../src/services/exitMatching',()=>({state:jest.fn(),correct:jest.fn()}));
const express=require('express'),request=require('supertest');
const router=require('../../src/routes/exitMatching.routes');
const service=require('../../src/services/exitMatching');
const {routeTemplate}=require('../../src/services/errorTelemetry')._internals;
function app(){const a=express();a.use(express.json());a.use('/api/trades',router);a.use((e,req,res,next)=>res.status(500).json({route:routeTemplate(req)}));return a;}
beforeEach(()=>jest.clearAllMocks());
test.each(['get','post'])('exit matching %s retains URL, auth and owner/trade identity',async method=>{
 const a=app(),path='/api/trades/synthetic-trade/exit-matching';
 await request(a)[method](path).expect(401);
 const fn=method==='get'?service.state:service.correct;fn.mockResolvedValue({ok:true});
 const response=await request(a)[method](path).set('x-synthetic-auth','yes').send({operation:'synthetic'}).expect(200);
 expect(response.body).toEqual({ok:true});expect(fn.mock.calls[0].slice(0,2)).toEqual(['synthetic-owner','synthetic-trade']);
});
test('exit matching unexpected errors expose a complete route template without request values',async()=>{
 service.state.mockRejectedValue(new Error('private synthetic row'));
 const response=await request(app()).get('/api/trades/synthetic-private-id/exit-matching?filter=private').set('x-synthetic-auth','yes').expect(500);
 expect(response.body.route).toBe('/api/trades/:id/exit-matching');expect(JSON.stringify(response.body)).not.toMatch(/synthetic-private-id|filter|private/);
});
