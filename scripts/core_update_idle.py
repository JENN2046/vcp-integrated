"""Read Core's deployment blockers within the caller's SQLite snapshot."""


def require_idle(db):
    # CoreStore.review parks the Work and converts outstanding dispatches
    # to unknown. No replay or release is part of an application update.
    blockers = (
        ("Work", "SELECT status FROM works WHERE status IN "
         "('queued','running','waiting_approval','cancelling') LIMIT 1"),
        ("Work", "SELECT 'pending_final' FROM works WHERE pending_final_json IS NOT NULL LIMIT 1"),
        ("tool", "SELECT status FROM work_invocations WHERE status='dispatched' LIMIT 1"),
        ("AgentAssistant", "SELECT state FROM core_aa_tasks WHERE state IN "
         "('accepted','waiting','running','cancelling') LIMIT 1"),
        ("AgentAssistant attempt", "SELECT COALESCE(state,'unknown') FROM core_aa_attempts WHERE state IS NULL OR state NOT IN "
         "('settled','not_dispatched') LIMIT 1"),
    )
    for label, query in blockers:
        row = db.execute(query).fetchone()
        if row:
            raise RuntimeError(f"Core busy: {label} ({row[0]})")
    return db.execute("SELECT count(*) FROM works WHERE status='review_required'").fetchone()[0]
