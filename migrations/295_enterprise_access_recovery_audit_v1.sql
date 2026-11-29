-- Mission29 2F: bounded revocation/recovery, never ownership or effect reversal.
-- No old migration, fixed role, tenant identity, credential or operating record is rewritten.
CREATE TABLE public.canonical_enterprise_recovery_revisions_v1(
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 subject_user_id UUID NOT NULL,
 subject_membership_id UUID NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 organization_revision INTEGER NOT NULL CHECK(organization_revision>0),
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 previous_id UUID,
 previous_digest TEXT,
 action TEXT NOT NULL CHECK(action IN('revoke_sessions','revoke_membership','restore_membership','recover_assignment')),
 subject_role TEXT NOT NULL CHECK(subject_role IN('owner','admin','member','viewer')),
 before_subject JSONB NOT NULL CHECK(jsonb_typeof(before_subject)='object'),
 after_subject JSONB NOT NULL CHECK(jsonb_typeof(after_subject)='object'),
 selected_sessions JSONB NOT NULL CHECK(jsonb_typeof(selected_sessions)='array' AND jsonb_array_length(selected_sessions)<=32),
 source JSONB NOT NULL CHECK(source='null'::JSONB OR jsonb_typeof(source)='object'),
 upstream_receipt JSONB NOT NULL CHECK(upstream_receipt='null'::JSONB OR jsonb_typeof(upstream_receipt)='object'),
 reason TEXT NOT NULL CHECK(public.canonical_enterprise_role_v1_text(to_jsonb(reason),2000,FALSE)),
 request_key UUID NOT NULL,
 request_digest TEXT NOT NULL CHECK(request_digest~'^[0-9a-f]{64}$'),
 request_document JSONB NOT NULL CHECK(jsonb_typeof(request_document)='object'),
 review_digest TEXT NOT NULL CHECK(review_digest~'^[0-9a-f]{64}$'),
 authority_binding TEXT NOT NULL CHECK(authority_binding~'^[0-9a-f]{64}$'),
 actor_user_id UUID NOT NULL,
 actor_session_id UUID NOT NULL,
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,subject_user_id,revision),
 UNIQUE(organization_id,id),
 UNIQUE(organization_id,subject_user_id,id),
 UNIQUE(organization_id,organization_revision),
 UNIQUE(organization_id,request_key),
 FOREIGN KEY(organization_id,subject_user_id,previous_id) REFERENCES public.canonical_enterprise_recovery_revisions_v1(organization_id,subject_user_id,id) ON DELETE RESTRICT,
 CHECK((revision=1 AND previous_id IS NULL AND previous_digest IS NULL) OR
  (revision>1 AND previous_id IS NOT NULL AND previous_digest IS NOT NULL AND previous_digest~'^[0-9a-f]{64}$'))
);
ALTER TABLE public.canonical_enterprise_recovery_revisions_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.canonical_enterprise_recovery_revisions_v1 FORCE ROW LEVEL SECURITY;
CREATE POLICY canonical_enterprise_recovery_v1_company ON public.canonical_enterprise_recovery_revisions_v1
 USING(organization_id::TEXT=current_setting('northstar.enterprise_recovery_company_id',TRUE))
 WITH CHECK(organization_id::TEXT=current_setting('northstar.enterprise_recovery_company_id',TRUE));
CREATE FUNCTION public.canonical_enterprise_recovery_v1_immutable()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Access recovery history is immutable' USING ERRCODE='42501'; END $$;
CREATE TRIGGER canonical_enterprise_recovery_v1_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON public.canonical_enterprise_recovery_revisions_v1
 FOR EACH STATEMENT EXECUTE FUNCTION public.canonical_enterprise_recovery_v1_immutable();
CREATE TRIGGER canonical_enterprise_recovery_v1_fence AFTER INSERT ON public.canonical_enterprise_recovery_revisions_v1
 FOR EACH ROW EXECUTE FUNCTION public.canonical_enterprise_assignment_v1_touch();

CREATE FUNCTION public.canonical_enterprise_recovery_v1_authority(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE current_identity JSONB;
BEGIN
 current_identity:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,locked);
 PERFORM set_config('northstar.enterprise_recovery_company_id',org::TEXT,TRUE);
 RETURN jsonb_build_object('contract','northstar.enterprise.access-recovery-authority.v1','subject',current_identity->'subject',
  'binding',public.canonical_enterprise_role_v1_digest(jsonb_build_array('northstar.enterprise.access-recovery-authority.v1',current_identity->>'binding')));
END $$;
CREATE FUNCTION public.canonical_enterprise_recovery_v1_subject(org UUID,subject_value UUID,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE row_value RECORD; safe JSONB; private_basis JSONB;
BEGIN
 IF locked THEN
  PERFORM 1 FROM public.users WHERE id=subject_value AND organization_id=org FOR UPDATE;
  PERFORM 1 FROM public.organization_memberships WHERE user_id=subject_value AND organization_id=org FOR UPDATE;
 END IF;
 SELECT u.id,u.status AS user_status,u.updated_at AS user_updated,u.xmin::TEXT AS user_tuple,
  m.id AS membership_id,m.role,m.status,m.revoked_at,m.updated_at,m.xmin::TEXT AS membership_tuple
 INTO row_value FROM public.users u JOIN public.organization_memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id
 WHERE u.id=subject_value AND u.organization_id=org;
 IF NOT FOUND OR (row_value.role IN('owner','admin','member','viewer')) IS NOT TRUE THEN RAISE EXCEPTION 'Recovery subject unavailable' USING ERRCODE='P0002'; END IF;
 safe:=jsonb_build_object('userId',subject_value,'membershipId',row_value.membership_id,'role',row_value.role,
  'userStatus',row_value.user_status,'membershipStatus',row_value.status,
  'revokedAt',CASE WHEN row_value.revoked_at IS NULL THEN NULL ELSE to_char(row_value.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END);
 -- Tuple versions are additional bounded comparison data, not durable/XID identities.
 private_basis:=safe||jsonb_build_object('userUpdated',to_char(row_value.user_updated AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'membershipUpdated',to_char(row_value.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'userTuple',row_value.user_tuple,'membershipTuple',row_value.membership_tuple);
 RETURN safe||jsonb_build_object('pin',public.canonical_enterprise_role_v1_digest(private_basis));
END $$;
CREATE FUNCTION public.canonical_enterprise_recovery_v1_sessions(org UUID,subject_value UUID,ids JSONB,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE item JSONB; prior TEXT:=NULL; row_value RECORD; safe JSONB; result JSONB:='[]'::JSONB;
BEGIN
 IF (jsonb_typeof(ids)='array' AND jsonb_array_length(ids) BETWEEN 1 AND 32) IS NOT TRUE THEN RAISE EXCEPTION 'Exact session IDs required' USING ERRCODE='22023'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(ids) LOOP
  IF (jsonb_typeof(item)='string' AND public.canonical_enterprise_role_v1_uuid(item#>>'{}') AND (prior IS NULL OR prior COLLATE "C"<(item#>>'{}') COLLATE "C")) IS NOT TRUE THEN
   RAISE EXCEPTION 'Session identity list invalid' USING ERRCODE='22023'; END IF;
  prior:=item#>>'{}';
  IF locked THEN PERFORM 1 FROM public.auth_sessions WHERE organization_id=org AND user_id=subject_value AND id=prior::UUID FOR UPDATE; END IF;
  SELECT id,membership_id,status,revoked_at,created_at,access_expires_at,refresh_expires_at,csrf_token_hash,xmin::TEXT AS tuple_version INTO row_value
   FROM public.auth_sessions WHERE organization_id=org AND user_id=subject_value AND id=prior::UUID;
  IF NOT FOUND THEN RAISE EXCEPTION 'Session selection unavailable' USING ERRCODE='P0002'; END IF;
  safe:=jsonb_build_object('id',row_value.id,'membershipId',row_value.membership_id,'status',row_value.status,
   'revokedAt',CASE WHEN row_value.revoked_at IS NULL THEN NULL ELSE to_char(row_value.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END,
   'createdAt',to_char(row_value.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
   'accessExpiresAt',to_char(row_value.access_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
   'refreshExpiresAt',to_char(row_value.refresh_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
  result:=result||jsonb_build_array(safe||jsonb_build_object('pin',public.canonical_enterprise_role_v1_digest(
   safe||jsonb_build_object('tuple',row_value.tuple_version,'csrfHash',rtrim(row_value.csrf_token_hash)))));
 END LOOP;RETURN result;
END $$;
CREATE FUNCTION public.canonical_enterprise_recovery_v1_pin(id_value UUID,revision_value INTEGER,digest_value TEXT)
RETURNS JSONB LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN id_value IS NULL THEN jsonb_build_object('id',NULL,'revision',0,'digest',NULL)
 ELSE jsonb_build_object('id',id_value,'revision',revision_value,'digest',digest_value) END
$$;
CREATE FUNCTION public.canonical_enterprise_recovery_v1_request(body JSONB,committed BOOLEAN)
RETURNS VOID LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE fields TEXT[]:=ARRAY['contract','action','subjectUserId','subjectMembershipId','subjectPin','expected','sessionIds','source','reason','authorityBinding','reviewExpiresAt']; source JSONB; deadline TIMESTAMPTZ;
BEGIN
 IF committed THEN fields:=fields||ARRAY['review','assignmentReview']; END IF;
 IF (public.canonical_enterprise_role_v1_keys(body,fields) AND octet_length(body::TEXT)<=65536
  AND body->>'contract'='northstar.enterprise.access-recovery.v1' AND body->>'action' IN('revoke_sessions','revoke_membership','restore_membership','recover_assignment')
  AND jsonb_typeof(body->'subjectUserId')='string' AND public.canonical_enterprise_role_v1_uuid(body->>'subjectUserId')
  AND jsonb_typeof(body->'subjectMembershipId')='string' AND public.canonical_enterprise_role_v1_uuid(body->>'subjectMembershipId')
  AND jsonb_typeof(body->'subjectPin')='string' AND (body->>'subjectPin')~'^[0-9a-f]{64}$'
  AND public.canonical_enterprise_role_v1_pin(body->'expected',TRUE) AND jsonb_typeof(body->'sessionIds')='array'
  AND jsonb_array_length(body->'sessionIds')<=32 AND public.canonical_enterprise_role_v1_text(body->'reason',2000,FALSE)
  AND jsonb_typeof(body->'authorityBinding')='string' AND (body->>'authorityBinding')~'^[0-9a-f]{64}$'
  AND jsonb_typeof(body->'reviewExpiresAt')='string' AND (body->>'reviewExpiresAt')~'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.000Z$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Access recovery request invalid' USING ERRCODE='22023'; END IF;
 deadline:=(body->>'reviewExpiresAt')::TIMESTAMPTZ;
 IF to_char(deadline AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>body->>'reviewExpiresAt' THEN RAISE EXCEPTION 'Recovery deadline invalid' USING ERRCODE='22023'; END IF;
 IF deadline<=clock_timestamp() OR deadline>clock_timestamp()+INTERVAL '300 seconds' THEN RAISE EXCEPTION 'Recovery review expired or unavailable' USING ERRCODE='42501'; END IF;
 IF body->>'action'='revoke_sessions' THEN
  IF jsonb_array_length(body->'sessionIds')=0 THEN RAISE EXCEPTION 'Exact selected sessions required' USING ERRCODE='22023'; END IF;
 ELSIF body->'sessionIds'<>'[]'::JSONB THEN RAISE EXCEPTION 'Session selection not applicable' USING ERRCODE='22023'; END IF;
 source:=body->'source';
 IF body->>'action'='restore_membership' THEN
  IF (public.canonical_enterprise_role_v1_keys(source,ARRAY['kind','pin']) AND source->>'kind'='membership_revocation'
   AND public.canonical_enterprise_role_v1_pin(source->'pin',FALSE)) IS NOT TRUE THEN RAISE EXCEPTION 'Recovery revocation source invalid' USING ERRCODE='22023'; END IF;
 ELSIF body->>'action'='recover_assignment' THEN
  IF (public.canonical_enterprise_role_v1_keys(source,ARRAY['kind','assignmentId','expected','replacementAssignmentId','expiresAt']) AND source->>'kind'='assignment'
   AND jsonb_typeof(source->'assignmentId')='string' AND public.canonical_enterprise_role_v1_uuid(source->>'assignmentId')
   AND jsonb_typeof(source->'replacementAssignmentId')='string' AND public.canonical_enterprise_role_v1_uuid(source->>'replacementAssignmentId')
   AND source->>'replacementAssignmentId'<>source->>'assignmentId' AND public.canonical_enterprise_role_v1_pin(source->'expected',FALSE)
   AND jsonb_typeof(source->'expiresAt')='string' AND (source->>'expiresAt')~'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.000Z$') IS NOT TRUE THEN
   RAISE EXCEPTION 'Recovery assignment source invalid' USING ERRCODE='22023'; END IF;
 ELSIF source<>'null'::JSONB THEN RAISE EXCEPTION 'Recovery source not applicable' USING ERRCODE='22023'; END IF;
 IF committed THEN
  IF (public.canonical_enterprise_role_v1_keys(body->'review',ARRAY['contract','digest','confirmed'])
   AND body#>>'{review,contract}'='northstar.enterprise.access-recovery-review.v1' AND body#>'{review,confirmed}'='true'::JSONB
   AND jsonb_typeof(body#>'{review,digest}')='string' AND (body#>>'{review,digest}')~'^[0-9a-f]{64}$') IS NOT TRUE THEN RAISE EXCEPTION 'Explicit recovery confirmation required' USING ERRCODE='22023'; END IF;
  IF body->>'action'='recover_assignment' THEN
   IF (public.canonical_enterprise_role_v1_keys(body->'assignmentReview',ARRAY['contract','digest','confirmed'])
    AND body#>>'{assignmentReview,contract}'='northstar.enterprise.assignment-review.v1' AND body#>'{assignmentReview,confirmed}'='true'::JSONB
    AND jsonb_typeof(body#>'{assignmentReview,digest}')='string' AND (body#>>'{assignmentReview,digest}')~'^[0-9a-f]{64}$') IS NOT TRUE THEN RAISE EXCEPTION 'Original assignment confirmation required' USING ERRCODE='22023'; END IF;
  ELSIF body->'assignmentReview'<>'null'::JSONB THEN RAISE EXCEPTION 'Assignment confirmation not applicable' USING ERRCODE='22023'; END IF;
 END IF;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RAISE EXCEPTION 'Recovery time invalid' USING ERRCODE='22023';
END $$;

CREATE FUNCTION public.canonical_enterprise_recovery_v1_plan(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,authority JSONB,body JSONB,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE subject JSONB; head public.canonical_enterprise_recovery_revisions_v1%ROWTYPE; previous JSONB; selected JSONB:='[]'::JSONB;
 old_assignment public.canonical_enterprise_assignment_revisions_v1%ROWTYPE; assignment_authority JSONB; assignment_body JSONB:='null'::JSONB; upstream JSONB:='null'::JSONB; grant_value JSONB; expiry_value TIMESTAMPTZ; result JSONB;
BEGIN
 PERFORM public.canonical_enterprise_recovery_v1_request(body,FALSE);
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Recovery authority changed' USING ERRCODE='40001'; END IF;
 subject:=public.canonical_enterprise_recovery_v1_subject(org,(body->>'subjectUserId')::UUID,locked);
 IF subject->>'membershipId' IS DISTINCT FROM body->>'subjectMembershipId' OR subject->>'pin' IS DISTINCT FROM body->>'subjectPin' THEN RAISE EXCEPTION 'Recovery subject changed' USING ERRCODE='40001'; END IF;
 IF subject->>'userStatus'<>'active' THEN RAISE EXCEPTION 'Recovery cannot restore account credentials or identity' USING ERRCODE='42501'; END IF;
 SELECT * INTO head FROM public.canonical_enterprise_recovery_revisions_v1 WHERE organization_id=org AND subject_user_id=(subject->>'userId')::UUID ORDER BY revision DESC LIMIT 1;
 previous:=public.canonical_enterprise_recovery_v1_pin(head.id,head.revision,head.digest);
 IF body->'expected' IS DISTINCT FROM previous THEN RAISE EXCEPTION 'Recovery head changed' USING ERRCODE='40001'; END IF;
 IF body->>'action'='revoke_sessions' THEN
  IF NOT((subject->>'userId')::UUID=actor OR (role_value='owner' AND subject->>'role'<>'owner')) THEN RAISE EXCEPTION 'Selected session authority unavailable' USING ERRCODE='42501'; END IF;
  IF (subject->>'membershipStatus'='active' AND subject->'revokedAt'='null'::JSONB) IS NOT TRUE THEN RAISE EXCEPTION 'Current subject membership required' USING ERRCODE='42501'; END IF;
  IF body->'sessionIds' @> jsonb_build_array(session_value::TEXT) THEN RAISE EXCEPTION 'Acting session must remain safe' USING ERRCODE='42501'; END IF;
  selected:=public.canonical_enterprise_recovery_v1_sessions(org,(subject->>'userId')::UUID,body->'sessionIds',locked);
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(selected) item WHERE (item->>'status'='active' AND item->'revokedAt'='null'::JSONB AND item->>'membershipId'=subject->>'membershipId') IS NOT TRUE) THEN
   RAISE EXCEPTION 'Selected session changed or revoked' USING ERRCODE='40001'; END IF;
 ELSE
  IF (role_value='owner' AND (subject->>'userId')::UUID<>actor AND subject->>'role' IN('admin','member','viewer')) IS NOT TRUE THEN
   RAISE EXCEPTION 'Owner/self/ownership transition unsupported' USING ERRCODE='42501'; END IF;
  IF body->>'action'='restore_membership' THEN
   IF (subject->>'membershipStatus'='revoked' AND subject->'revokedAt'<>'null'::JSONB AND head.id IS NOT NULL AND head.action='revoke_membership'
    AND body#>'{source,pin}'=previous AND head.after_subject=subject AND head.subject_membership_id=(subject->>'membershipId')::UUID) IS NOT TRUE THEN
    RAISE EXCEPTION 'Only exact attributable non-owner revocation can recover' USING ERRCODE='42501'; END IF;
  ELSE
   IF (subject->>'membershipStatus'='active' AND subject->'revokedAt'='null'::JSONB) IS NOT TRUE THEN RAISE EXCEPTION 'Active non-owner subject required' USING ERRCODE='42501'; END IF;
  END IF;
 END IF;
 IF body->>'action'='recover_assignment' THEN
  SELECT * INTO old_assignment FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND assignment_id=(body#>>'{source,assignmentId}')::UUID ORDER BY revision DESC LIMIT 1;
  IF (old_assignment.id IS NOT NULL AND body#>'{source,expected}'=public.canonical_enterprise_recovery_v1_pin(old_assignment.id,old_assignment.revision,old_assignment.digest)
   AND old_assignment.recipient_user_id=(subject->>'userId')::UUID AND old_assignment.recipient_membership_id=(subject->>'membershipId')::UUID
   AND (old_assignment.state='revoked' OR old_assignment.expires_at<=clock_timestamp())) IS NOT TRUE THEN RAISE EXCEPTION 'Recovery assignment source changed or still live' USING ERRCODE='42501'; END IF;
  expiry_value:=(body#>>'{source,expiresAt}')::TIMESTAMPTZ;
  IF to_char(expiry_value AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>body#>>'{source,expiresAt}' OR expiry_value<=clock_timestamp() OR expiry_value>clock_timestamp()+INTERVAL '24 hours' THEN
   RAISE EXCEPTION 'Recovery grant expiry exceeds bound' USING ERRCODE='22023'; END IF;
  grant_value:=old_assignment.grant_document||jsonb_build_object('expiresAt',body#>'{source,expiresAt}');
  assignment_authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,TRUE,locked);
  assignment_body:=jsonb_build_object('contract','northstar.enterprise.assignment-lifecycle.v1','action','grant','assignmentId',body#>'{source,replacementAssignmentId}',
   'expected',public.canonical_enterprise_recovery_v1_pin(NULL,NULL,NULL),'grant',grant_value,'reason',body->'reason','authorityBinding',assignment_authority->'binding');
  upstream:=public.canonical_enterprise_assignment_v1_preview(org,actor,role_value,session_value,csrf,assignment_body);
 END IF;
 result:=jsonb_build_object('contract','northstar.enterprise.access-recovery-review.v1','action',body->'action','subject',subject,'previous',previous,
  'selectedSessions',selected,'source',body->'source','reason',body->'reason','reviewExpiresAt',body->'reviewExpiresAt','authorityBinding',authority->'binding',
  'assignmentBody',assignment_body,'assignmentReview',CASE WHEN upstream='null'::JSONB THEN NULL ELSE upstream->'review' END,
  'assignmentPlan',CASE WHEN upstream='null'::JSONB THEN NULL ELSE upstream->'plan' END,
  'ownershipTransferSupported',FALSE,'existingEffectsReversed',FALSE,'futureSessionCancellationClaimed',FALSE);
 RETURN result||jsonb_build_object('reviewDigest',public.canonical_enterprise_role_v1_digest(result));
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RAISE EXCEPTION 'Recovery grant time invalid' USING ERRCODE='22023';
END $$;
CREATE FUNCTION public.canonical_enterprise_recovery_v1_projection(r public.canonical_enterprise_recovery_revisions_v1,managed BOOLEAN)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('pin',public.canonical_enterprise_recovery_v1_pin(r.id,r.revision,r.digest),'subjectUserId',r.subject_user_id,
 'subjectMembershipId',r.subject_membership_id,'action',r.action,'recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
 'authorization','not_evaluated','notReusable',TRUE,'externalEffectReversed',FALSE,'inFlightCancellationClaimed',FALSE)
 ||CASE WHEN managed THEN jsonb_build_object('actorUserId',r.actor_user_id,'actorSessionId',r.actor_session_id,'reason',r.reason,
  'beforeSubject',r.before_subject,'afterSubject',r.after_subject,'selectedSessions',r.selected_sessions,'source',r.source,'upstreamReceipt',r.upstream_receipt)
 ELSE '{}'::JSONB END
$$;

CREATE FUNCTION public.canonical_enterprise_recovery_v1_read(org UUID,actor UUID,role_value TEXT,session_value UUID,subject_value UUID,mode TEXT,before_revision INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; subject JSONB; head public.canonical_enterprise_recovery_revisions_v1%ROWTYPE; ids JSONB; rows_value JSONB; managed BOOLEAN; count_value INTEGER;
BEGIN
 authority:=public.canonical_enterprise_recovery_v1_authority(org,actor,role_value,session_value,NULL,FALSE);
 IF subject_value IS NULL OR mode NOT IN('subject','history') OR mode IS NULL OR (before_revision IS NOT NULL AND (before_revision<1 OR mode<>'history')) THEN RAISE EXCEPTION 'Recovery read invalid' USING ERRCODE='22023'; END IF;
 managed:=role_value IN('owner','admin');
 IF subject_value<>actor AND NOT managed THEN RAISE EXCEPTION 'Recovery subject unavailable' USING ERRCODE='P0002'; END IF;
 subject:=public.canonical_enterprise_recovery_v1_subject(org,subject_value,FALSE);
 SELECT * INTO head FROM public.canonical_enterprise_recovery_revisions_v1 WHERE organization_id=org AND subject_user_id=subject_value ORDER BY revision DESC LIMIT 1;
 IF mode='history' THEN
  SELECT COALESCE(jsonb_agg(public.canonical_enterprise_recovery_v1_projection(r,managed) ORDER BY revision DESC),'[]'::JSONB),count(*) INTO rows_value,count_value
   FROM(SELECT * FROM public.canonical_enterprise_recovery_revisions_v1 WHERE organization_id=org AND subject_user_id=subject_value AND (before_revision IS NULL OR revision<before_revision) ORDER BY revision DESC LIMIT 101) r;
  RETURN jsonb_build_object('contract','northstar.enterprise.access-recovery-history.v1','subjectUserId',subject_value,'items',CASE WHEN count_value>100 THEN rows_value-100 ELSE rows_value END,
   'truncated',count_value>100,'authorization','not_evaluated','notReusable',TRUE);
 END IF;
 ids:='[]'::JSONB;count_value:=0;
 IF subject_value=actor OR (role_value='owner' AND subject->>'role'<>'owner') THEN
  SELECT COALESCE(jsonb_agg(id::TEXT ORDER BY id),'[]'::JSONB),count(*) INTO ids,count_value FROM(
   SELECT id FROM public.auth_sessions WHERE organization_id=org AND user_id=subject_value AND status='active' AND revoked_at IS NULL ORDER BY id LIMIT 33) listed;
  IF count_value>32 THEN ids:=ids-32; END IF;
  IF jsonb_array_length(ids)>0 THEN rows_value:=public.canonical_enterprise_recovery_v1_sessions(org,subject_value,ids,FALSE); ELSE rows_value:='[]'::JSONB; END IF;
 ELSE rows_value:='[]'::JSONB; END IF;
 RETURN jsonb_build_object('contract','northstar.enterprise.access-recovery-subject.v1','authority',authority,'subject',subject,
  'expected',public.canonical_enterprise_recovery_v1_pin(head.id,head.revision,head.digest),'sessions',rows_value,'sessionsTruncated',count_value>32,
  'sessionDisclosure',CASE WHEN subject_value=actor OR(role_value='owner' AND subject->>'role'<>'owner') THEN 'bounded_explicit_selection' ELSE 'not_disclosed' END,
  'unsupportedOwnershipTransitions',jsonb_build_array('promote_owner','demote_owner','transfer_owner','revoke_owner_membership'),
  'authorization','not_evaluated','notReusable',TRUE,'existingEffectsReversed',FALSE);
END $$;
CREATE FUNCTION public.canonical_enterprise_recovery_v1_preview(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; plan JSONB;
BEGIN
 IF csrf IS NULL THEN RAISE EXCEPTION 'Current recovery CSRF required' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_recovery_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 plan:=public.canonical_enterprise_recovery_v1_plan(org,actor,role_value,session_value,csrf,authority,body,FALSE);
 RETURN jsonb_build_object('contract','northstar.enterprise.access-recovery-review.v1','plan',plan,
  'review',jsonb_build_object('contract','northstar.enterprise.access-recovery-review.v1','digest',plan->'reviewDigest','confirmed',FALSE),
  'assignmentReview',plan->'assignmentReview','authorization','not_evaluated');
END $$;
CREATE FUNCTION public.canonical_enterprise_recovery_v1_commit(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,request_value UUID,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; prior public.canonical_enterprise_recovery_revisions_v1%ROWTYPE; head public.canonical_enterprise_recovery_revisions_v1%ROWTYPE;
 stored public.canonical_enterprise_recovery_revisions_v1%ROWTYPE; recovered public.canonical_enterprise_assignment_revisions_v1%ROWTYPE;
 subject JSONB; after_value JSONB; plan JSONB; core JSONB; request_hash TEXT; selected JSONB:='[]'::JSONB; upstream JSONB:='null'::JSONB;
 new_id UUID; moment TIMESTAMPTZ; organization_number INTEGER; row_hash TEXT; affected INTEGER; ids UUID[]; selected_ids JSONB;
BEGIN
 IF csrf IS NULL OR request_value IS NULL THEN RAISE EXCEPTION 'Current recovery transaction authority required' USING ERRCODE='42501'; END IF;
 PERFORM public.canonical_enterprise_recovery_v1_request(body,TRUE);
 authority:=public.canonical_enterprise_recovery_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 PERFORM public.canonical_enterprise_assignment_v1_fence(org);
 -- Normal login/refresh/logout take identity rows before their organization
 -- FK/material write locks. Never wait on that opposite order while holding
 -- the canonical company fence: reject contention atomically for fresh review.
 -- The inherited advisory/fence is acquired without mutation or blocking;
 -- actual auth writes below still execute their unchanged original triggers.
 BEGIN
  IF NOT pg_try_advisory_xact_lock(230004,4) THEN RAISE EXCEPTION 'Recovery auth authority is busy' USING ERRCODE='40001'; END IF;
  PERFORM revision FROM public.canonical_material_authority_fence WHERE singleton FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Recovery auth authority unavailable' USING ERRCODE='40001'; END IF;
  PERFORM 1 FROM public.users WHERE organization_id=org AND id IN(actor,(body->>'subjectUserId')::UUID) ORDER BY id FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.organization_memberships WHERE organization_id=org AND user_id IN(actor,(body->>'subjectUserId')::UUID) ORDER BY id FOR UPDATE NOWAIT;
  IF body->>'action' IN('revoke_membership','restore_membership') AND
   (SELECT count(*) FROM public.auth_sessions WHERE organization_id=org AND user_id=(body->>'subjectUserId')::UUID AND status='active')>256 THEN
   RAISE EXCEPTION 'Recovery active-session batch bound reached' USING ERRCODE='54000'; END IF;
  SELECT COALESCE(array_agg(s.id ORDER BY s.id),'{}'::UUID[]) INTO ids FROM public.auth_sessions s
   WHERE s.organization_id=org AND ((s.user_id=actor AND s.id=session_value) OR
    (s.user_id=(body->>'subjectUserId')::UUID AND ((body->>'action' IN('revoke_membership','restore_membership') AND s.status='active') OR
     (body->>'action'='revoke_sessions' AND body->'sessionIds' ? s.id::TEXT))));
  PERFORM 1 FROM public.auth_sessions WHERE organization_id=org AND id=ANY(ids) ORDER BY id FOR UPDATE NOWAIT;
  IF (SELECT count(*) FROM public.auth_refresh_tokens WHERE session_id=ANY(ids) AND status='active')>512 THEN
   RAISE EXCEPTION 'Recovery active-refresh batch bound reached' USING ERRCODE='54000'; END IF;
  PERFORM 1 FROM public.auth_refresh_tokens WHERE session_id=ANY(ids) AND status='active' ORDER BY id FOR UPDATE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'Recovery auth authority changed while busy' USING ERRCODE='40001';
 END;
 authority:=public.canonical_enterprise_recovery_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
 PERFORM public.canonical_enterprise_recovery_v1_request(body,TRUE);
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Recovery acting authority changed' USING ERRCODE='40001'; END IF;
 request_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_recovery_revisions_v1 WHERE organization_id=org AND request_key=request_value;
 IF prior.id IS NOT NULL THEN
  IF prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value THEN RAISE EXCEPTION 'Recovery key already used' USING ERRCODE='40001'; END IF;
  subject:=public.canonical_enterprise_recovery_v1_subject(org,prior.subject_user_id,TRUE);
  SELECT * INTO head FROM public.canonical_enterprise_recovery_revisions_v1 WHERE organization_id=org AND subject_user_id=prior.subject_user_id ORDER BY revision DESC LIMIT 1;
  IF head.id<>prior.id OR subject IS DISTINCT FROM prior.after_subject THEN RAISE EXCEPTION 'Recovery receipt current subject changed' USING ERRCODE='40001'; END IF;
  IF prior.action='revoke_sessions' THEN
   selected:=public.canonical_enterprise_recovery_v1_sessions(org,prior.subject_user_id,body->'sessionIds',TRUE);
   IF selected IS DISTINCT FROM prior.selected_sessions THEN RAISE EXCEPTION 'Recovered selected sessions changed' USING ERRCODE='40001'; END IF;
  ELSIF prior.action='recover_assignment' THEN
   SELECT * INTO recovered FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND assignment_id=(body#>>'{source,replacementAssignmentId}')::UUID ORDER BY revision DESC LIMIT 1;
   IF (recovered.id IS NOT NULL AND recovered.state='granted' AND recovered.expires_at>clock_timestamp()
    AND public.canonical_enterprise_recovery_v1_pin(recovered.id,recovered.revision,recovered.digest)=prior.upstream_receipt->'pin'
    AND recovered.grant_basis->'recipient'=public.canonical_enterprise_assignment_v1_subject(org,prior.subject_user_id,prior.subject_membership_id,TRUE)
    AND recovered.grant_basis->'grantor'=public.canonical_enterprise_assignment_v1_subject(org,actor,(authority#>>'{subject,membershipId}')::UUID,TRUE)) IS NOT TRUE THEN
    RAISE EXCEPTION 'Recovered new assignment no longer current' USING ERRCODE='42501'; END IF;
   PERFORM public.canonical_enterprise_assignment_v1_role(org,recovered.role_id,recovered.grant_document->'rolePin');
   PERFORM public.canonical_enterprise_assignment_v1_locations(org,recovered.grant_document->'scope');
  END IF;
  PERFORM public.canonical_enterprise_recovery_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
  PERFORM public.canonical_enterprise_recovery_v1_request(body,TRUE);
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_recovery_v1_projection(prior,role_value IN('owner','admin')),'authorization','not_evaluated');
 END IF;
 core:=body-'review'-'assignmentReview';
 plan:=public.canonical_enterprise_recovery_v1_plan(org,actor,role_value,session_value,csrf,authority,core,TRUE);
 IF body#>>'{review,digest}' IS DISTINCT FROM plan->>'reviewDigest' THEN RAISE EXCEPTION 'Recovery review changed' USING ERRCODE='40001'; END IF;
 subject:=plan->'subject';
 SELECT * INTO head FROM public.canonical_enterprise_recovery_revisions_v1 WHERE organization_id=org AND subject_user_id=(subject->>'userId')::UUID ORDER BY revision DESC LIMIT 1;
 IF COALESCE(head.revision,0)=2147483647 THEN RAISE EXCEPTION 'Recovery history bound reached' USING ERRCODE='54000'; END IF;
 IF body->>'action'='revoke_sessions' THEN
  SELECT array_agg(value::UUID ORDER BY value) INTO ids FROM jsonb_array_elements_text(body->'sessionIds');
  UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='enterprise_recovery'
   WHERE organization_id=org AND user_id=(subject->>'userId')::UUID AND id=ANY(ids) AND status='active' AND revoked_at IS NULL;
  GET DIAGNOSTICS affected=ROW_COUNT;
  IF affected<>cardinality(ids) THEN RAISE EXCEPTION 'Selected session state changed' USING ERRCODE='40001'; END IF;
  UPDATE public.auth_refresh_tokens token SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='enterprise_recovery'
   FROM public.auth_sessions s WHERE token.session_id=s.id AND s.organization_id=org AND s.user_id=(subject->>'userId')::UUID AND s.id=ANY(ids) AND token.status='active';
  selected:=public.canonical_enterprise_recovery_v1_sessions(org,(subject->>'userId')::UUID,body->'sessionIds',TRUE);
 ELSIF body->>'action' IN('revoke_membership','restore_membership') THEN
  -- Account login/refresh already lock user+membership before session/token.
  -- Follow that order. Membership denial gates future issuance; restoration
  -- never reactivates any old session/refresh family, even a prior snapshot.
  IF (SELECT count(*) FROM public.auth_sessions WHERE organization_id=org AND user_id=(subject->>'userId')::UUID AND status='active')>256
   OR(SELECT count(*) FROM public.auth_refresh_tokens token JOIN public.auth_sessions s ON s.id=token.session_id WHERE s.organization_id=org AND s.user_id=(subject->>'userId')::UUID AND token.status='active')>512 THEN
   RAISE EXCEPTION 'Recovery active-session batch bound reached' USING ERRCODE='54000'; END IF;
  PERFORM 1 FROM public.auth_sessions WHERE organization_id=org AND user_id=(subject->>'userId')::UUID AND status='active' ORDER BY id FOR UPDATE;
  UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='enterprise_recovery'
   WHERE organization_id=org AND user_id=(subject->>'userId')::UUID AND status='active';
  UPDATE public.auth_refresh_tokens token SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='enterprise_recovery'
   FROM public.auth_sessions s WHERE token.session_id=s.id AND s.organization_id=org AND s.user_id=(subject->>'userId')::UUID AND token.status='active';
  UPDATE public.organization_memberships SET status=CASE WHEN body->>'action'='restore_membership' THEN 'active' ELSE 'revoked' END,
   revoked_at=CASE WHEN body->>'action'='restore_membership' THEN NULL ELSE clock_timestamp() END,updated_at=clock_timestamp()
   WHERE organization_id=org AND user_id=(subject->>'userId')::UUID AND id=(subject->>'membershipId')::UUID;
  GET DIAGNOSTICS affected=ROW_COUNT;
  IF affected<>1 THEN RAISE EXCEPTION 'Recovery membership changed' USING ERRCODE='40001'; END IF;
 ELSE
  IF body#>>'{assignmentReview,digest}' IS DISTINCT FROM plan#>>'{assignmentReview,digest}' THEN RAISE EXCEPTION 'Original assignment review changed' USING ERRCODE='40001'; END IF;
  IF EXISTS(SELECT 1 FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND request_key=request_value) THEN RAISE EXCEPTION 'Recovery cannot adopt an existing assignment receipt' USING ERRCODE='40001'; END IF;
  upstream:=public.canonical_enterprise_assignment_v1_commit(org,actor,role_value,session_value,csrf,request_value,
   plan->'assignmentBody'||jsonb_build_object('review',body->'assignmentReview'));
  IF upstream->'replayed' IS DISTINCT FROM 'false'::JSONB THEN RAISE EXCEPTION 'Recovery requires a new assignment' USING ERRCODE='40001'; END IF;
  upstream:=upstream->'receipt';
 END IF;
 after_value:=public.canonical_enterprise_recovery_v1_subject(org,(subject->>'userId')::UUID,TRUE);
 PERFORM public.canonical_enterprise_recovery_v1_request(body,TRUE);
 SELECT COALESCE(max(organization_revision),0) INTO organization_number FROM public.canonical_enterprise_recovery_revisions_v1 WHERE organization_id=org;
 IF organization_number=2147483647 THEN RAISE EXCEPTION 'Company recovery history bound reached' USING ERRCODE='54000'; END IF;
 organization_number:=organization_number+1;new_id:=gen_random_uuid();moment:=clock_timestamp();
 row_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'id',new_id,'organizationRevision',organization_number,
  'plan',plan,'afterSubject',after_value,'selectedSessions',selected,'upstreamReceipt',upstream,'requestDigest',request_hash,'actorUserId',actor,'sessionId',session_value,
  'recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
 INSERT INTO public.canonical_enterprise_recovery_revisions_v1(organization_id,subject_user_id,subject_membership_id,revision,organization_revision,id,previous_id,previous_digest,
  action,subject_role,before_subject,after_subject,selected_sessions,source,upstream_receipt,reason,request_key,request_digest,request_document,review_digest,authority_binding,actor_user_id,actor_session_id,recorded_at,digest)
 VALUES(org,(subject->>'userId')::UUID,(subject->>'membershipId')::UUID,COALESCE(head.revision,0)+1,organization_number,new_id,head.id,head.digest,
  body->>'action',subject->>'role',subject,after_value,selected,body->'source',upstream,body->>'reason',request_value,request_hash,body,plan->>'reviewDigest',authority->>'binding',actor,session_value,moment,row_hash)
 RETURNING * INTO stored;
 PERFORM public.canonical_enterprise_recovery_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
 PERFORM public.canonical_enterprise_recovery_v1_request(body,TRUE);
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_recovery_v1_projection(stored,role_value IN('owner','admin')),'authorization','not_evaluated');
END $$;

REVOKE ALL ON TABLE public.canonical_enterprise_recovery_revisions_v1 FROM PUBLIC;
DO $revoke$
DECLARE f RECORD; runtime_role TEXT:=current_setting('northstar.runtime_role',TRUE);
BEGIN
 FOR f IN SELECT oid::regprocedure AS identity FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'canonical_enterprise_recovery_v1_%' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',f.identity);
  IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.identity,runtime_role); END IF;
 END LOOP;
 IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON TABLE public.canonical_enterprise_recovery_revisions_v1 FROM %I',runtime_role); END IF;
END $revoke$;
