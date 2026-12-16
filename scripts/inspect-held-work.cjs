'use strict';

// Operator inspection only. The caller supplies its already-bound Core and
// original ID. No database path, batch release, model call or retry endpoint.
module.exports = function inspectHeldWork(core, id) {
    const {store}=core;
    const {reviewImpact, pendingRefusal}=require('../apps/server/core/workRecovery');
    const row=store.work(id);
    if (!row) return {decision:'retain',reason:'missing_work'};
    const result=(decision,reason)=>({decision,reason,status:row.status,originalError:row.error_code});
    if (row.status==='review_released') return result('retain','manual_release_is_not_permission');
    if (reviewImpact(store,id,row.principal)?.independentCoordination) return result('independent','studio_history');
    if (row.pending_final_json) return result('retain','check_staged_reply');
    if (!core.resolveAcceptedTopic(row)) return result('operator','authority_unavailable');
    if (store.unresolved(id)) return result('retain','reconcile_original_invocation');
    if (store.db.prepare('SELECT 1 FROM core_aa_tasks WHERE work_id=?').get(id)) return result('retain','verify_original_delegate');
    if (store.hasEffects(id)) return result('retain','check_business_receipt');
    if (pendingRefusal(store,row)) return result('eligible','initial_rate_refusal');
    return result('retain','no_verified_refusal');
};
