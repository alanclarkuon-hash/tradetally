import {mount,flushPromises} from '@vue/test-utils'
import {vi,it,expect,afterEach} from 'vitest'
import api from '@/services/api'
import IgIngestionStatus from './IgIngestionStatus.vue'
vi.mock('@/services/api',()=>({default:{get:vi.fn()}}))
afterEach(()=>vi.clearAllMocks())
it('shows failed and successful results with no financial amounts',async()=>{
 api.get.mockResolvedValue({data:{data:{enabled:true,running:false,source:{pending:1},documents:[{id:'one',account_name:'Synthetic account',statement_date:'2026-10-05',status:'conflict',reason:'Different values require review.'}]}}})
 const w=mount(IgIngestionStatus);await flushPromises();expect(w.text()).toContain('Automatic ingestion enabled');expect(w.text()).toContain('Conflicting statement');expect(w.text()).toContain('2026-10-05');w.unmount()
})
it('reports a status endpoint failure without a raw server error',async()=>{
 api.get.mockRejectedValue(new Error('private details'));const w=mount(IgIngestionStatus);await flushPromises();expect(w.text()).toContain('Unable to load IG statement status');expect(w.text()).not.toContain('private details');w.unmount()
})

it('separates confirmed balances with incomplete cash activity from trade review',async()=>{
 api.get.mockResolvedValue({data:{data:{enabled:true,documents:[{id:'partial',status:'imported',cashActivityIncomplete:true,needsReview:false,reason:'Itemised payments imported; unitemised movements excluded from income.'}]}}});
 const w=mount(IgIngestionStatus);await flushPromises();expect(w.text()).toContain('Balance confirmed');expect(w.text()).toContain('1 statements have partly itemised cash activity');expect(w.text()).not.toContain('need reconciliation or review');w.unmount();
});

it('distinguishes retained review files and cash-only evidence from queued imports and full valuations',async()=>{
 api.get.mockResolvedValue({data:{data:{enabled:true,source:{pending:0,retained:2},documents:[{id:'cash',status:'imported',cashOnly:true,reason:'Itemised cash activity imported. Holdings not supplied.'}]}}});
 const w=mount(IgIngestionStatus);await flushPromises();expect(w.text()).toContain('0 files queued');expect(w.text()).toContain('2 files retained for review');expect(w.text()).toContain('Cash activity imported');expect(w.text()).not.toContain('Balance confirmed');w.unmount();
});
it('keeps pending cash-only reconciliation visibly pending',async()=>{
 api.get.mockResolvedValue({data:{data:{enabled:true,documents:[{id:'pending',status:'imported',cashOnly:true,needsReview:true}]}}});
 const w=mount(IgIngestionStatus);await flushPromises();expect(w.text()).toContain('Cash activity pending');expect(w.text()).toContain('1 statements need reconciliation or review');w.unmount();
});
