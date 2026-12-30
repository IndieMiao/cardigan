-- C-1114: the host retries removal of an ended attempt's residue itself.
-- `retries` drives the backoff, `occupied_since` is when processes were first
-- found holding the residue and `escalated_at` when that went to host ops.
ALTER TABLE check_recovery_registrations ADD COLUMN retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE check_recovery_registrations ADD COLUMN occupied_since TEXT;
ALTER TABLE check_recovery_registrations ADD COLUMN escalated_at TEXT;

-- Earlier inspections could only diagnose (Q-539). Every registration that is
-- not cleaned gets one full inspection under the cleaning rules; its stored
-- result stays, so an unchanged outcome adds no event or notice.
UPDATE check_recovery_registrations SET state='pending', next_inspection_at='' WHERE state<>'cleaned';

-- An ended attempt that never registered its directories (cancelled during
-- checkout, or older than C-329) is adopted from the reconciliation finding.
-- Its identity is observed remotely, so the binding only marks the adoption.
CREATE TRIGGER check_recovery_adoption_insert AFTER INSERT ON events
WHEN NEW.type='merge_check_residue_adopted'
 AND json_extract(NEW.doc,'$.actor.kind')='system' AND json_extract(NEW.doc,'$.actor.project_id')=NEW.project_id
 AND NEW.card_id IS NOT NULL AND json_type(NEW.doc,'$.payload.attempt_id')='text'
 AND json_type(NEW.doc,'$.payload.candidate_sha')='text' AND json_type(NEW.doc,'$.payload.executor_key')='text'
BEGIN
 INSERT OR IGNORE INTO check_recovery_registrations(project_id,registration_id,card_id,attempt_id,candidate_sha,executor_key,binding)
 VALUES(NEW.project_id,NEW.id,NEW.card_id,json_extract(NEW.doc,'$.payload.attempt_id'),json_extract(NEW.doc,'$.payload.candidate_sha'),json_extract(NEW.doc,'$.payload.executor_key'),'{"adopted":true}');
END;
