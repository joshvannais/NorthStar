-- One explicit administrative intent; no role, membership or operating grant.
-- All288 historical migrations, including292, remain byte-immutable.
CREATE FUNCTION public.canonical_enterprise_delegation_v1_person(v JSONB)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT COALESCE(public.canonical_enterprise_role_v1_keys(v,ARRAY['actorUserId','membershipId','assignmentId','assignmentPin'])
  AND jsonb_typeof(v->'actorUserId')='string' AND public.canonical_enterprise_role_v1_uuid(v->>'actorUserId')
  AND jsonb_typeof(v->'membershipId')='string' AND public.canonical_enterprise_role_v1_uuid(v->>'membershipId')
  AND jsonb_typeof(v->'assignmentId')='string' AND public.canonical_enterprise_role_v1_uuid(v->>'assignmentId')
  AND public.canonical_enterprise_role_v1_pin(v->'assignmentPin',FALSE),FALSE)
$$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_proposal(v JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE item JSONB; previous_actor TEXT; ids JSONB; touched JSONB; ordinal BIGINT; memberships TEXT[]:=ARRAY[]::TEXT[];
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(v,ARRAY['issuerAssignment','recipient','approvers','threshold','scope','operation','request','expiresAt'])
  AND octet_length(v::TEXT)<=65536 AND public.canonical_enterprise_role_v1_keys(v->'issuerAssignment',ARRAY['assignmentId','assignmentPin'])
  AND jsonb_typeof(v#>'{issuerAssignment,assignmentId}')='string' AND public.canonical_enterprise_role_v1_uuid(v#>>'{issuerAssignment,assignmentId}')
  AND public.canonical_enterprise_role_v1_pin(v#>'{issuerAssignment,assignmentPin}',FALSE)
  AND public.canonical_enterprise_delegation_v1_person(v->'recipient') AND jsonb_typeof(v->'approvers')='array'
  AND jsonb_array_length(v->'approvers') BETWEEN 1 AND 8 AND jsonb_typeof(v->'threshold')='number'
  AND (v->>'threshold')~'^[1-8]$' AND (v->>'threshold')::INTEGER<=jsonb_array_length(v->'approvers')
  AND public.canonical_enterprise_assignment_v1_scope(v->'scope') AND jsonb_typeof(v->'request')='object'
  AND jsonb_typeof(v->'expiresAt')='string' AND (v->>'expiresAt')~'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.000Z$') IS NOT TRUE THEN RETURN FALSE; END IF;
 IF to_char((v->>'expiresAt')::TIMESTAMPTZ AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>v->>'expiresAt' THEN RETURN FALSE; END IF;
 SELECT n INTO ordinal FROM jsonb_array_elements(public.canonical_enterprise_role_v1_catalogue()) WITH ORDINALITY t(value,n) WHERE value->'operation'=v->'operation';
 IF ordinal IS NULL OR ordinal NOT IN(7,9,11,13,15,17,19) OR v#>'{request,action}' IS DISTINCT FROM v#>'{operation,action}' THEN RETURN FALSE; END IF;
 IF v#>>'{operation,action}'='create' THEN
  IF v->'scope'<>'{"kind":"company"}'::JSONB THEN RETURN FALSE; END IF;
 ELSE
  IF v#>>'{scope,kind}'<>'locations' THEN RETURN FALSE; END IF;
  SELECT jsonb_agg(value ORDER BY value) INTO touched FROM jsonb_array_elements(
   jsonb_build_array(v#>'{request,locationId}')||CASE WHEN v#>>'{operation,action}'='transfer' THEN jsonb_build_array(v#>'{request,change,target,locationId}') ELSE '[]'::JSONB END)t(value);
  IF v#>'{scope,locationIds}' IS DISTINCT FROM touched THEN RETURN FALSE; END IF;
 END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(v->'approvers') LOOP
  IF public.canonical_enterprise_delegation_v1_person(item) IS NOT TRUE OR item->>'actorUserId'=v#>>'{recipient,actorUserId}'
   OR item->>'membershipId'=v#>>'{recipient,membershipId}' OR (previous_actor IS NOT NULL AND item->>'actorUserId'<=previous_actor)
   OR item->>'membershipId'=ANY(memberships) THEN RETURN FALSE; END IF;
  previous_actor:=item->>'actorUserId'; memberships:=array_append(memberships,item->>'membershipId');
 END LOOP;
 RETURN TRUE;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN FALSE;
END $$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_revision(rev INTEGER,event TEXT,state_value TEXT,previous UUID,previous_hash TEXT)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT COALESCE((rev=1 AND event='issue' AND state_value='open' AND previous IS NULL AND previous_hash IS NULL)
  OR (rev>1 AND event IN('approve','reject','cancel','execute') AND previous IS NOT NULL AND length(previous_hash)=64 AND previous_hash~'^[0-9a-f]{64}$'
   AND state_value=CASE event WHEN 'approve' THEN 'open' WHEN 'reject' THEN 'rejected' WHEN 'cancel' THEN 'cancelled' ELSE 'executed' END),FALSE)
$$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_columns(v JSONB,issuer_assignment UUID,issuer_revision UUID,recipient UUID,membership_value UUID,recipient_assignment UUID,recipient_revision UUID,expires_value TIMESTAMPTZ)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT COALESCE(public.canonical_enterprise_delegation_v1_proposal(v)
  AND (v#>>'{issuerAssignment,assignmentId}')::UUID=issuer_assignment AND (v#>>'{issuerAssignment,assignmentPin,id}')::UUID=issuer_revision
  AND (v#>>'{recipient,actorUserId}')::UUID=recipient AND (v#>>'{recipient,membershipId}')::UUID=membership_value
  AND (v#>>'{recipient,assignmentId}')::UUID=recipient_assignment AND (v#>>'{recipient,assignmentPin,id}')::UUID=recipient_revision
  AND (v->>'expiresAt')::TIMESTAMPTZ=expires_value,FALSE)
$$;

CREATE TABLE public.canonical_enterprise_delegation_revisions_v1(
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 delegation_id UUID NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), organization_revision INTEGER NOT NULL CHECK(organization_revision>0),
 id UUID NOT NULL DEFAULT gen_random_uuid(), previous_id UUID, previous_digest TEXT,
 action TEXT NOT NULL CHECK(action IN('issue','approve','reject','cancel','execute')), state TEXT NOT NULL CHECK(state IN('open','rejected','cancelled','executed')),
 issuer_user_id UUID NOT NULL, issuer_membership_id UUID NOT NULL, issuer_session_id UUID NOT NULL,
 issuer_assignment_id UUID NOT NULL, issuer_assignment_revision_id UUID NOT NULL,
 recipient_user_id UUID NOT NULL, recipient_membership_id UUID NOT NULL, recipient_assignment_id UUID NOT NULL, recipient_assignment_revision_id UUID NOT NULL,
 expires_at TIMESTAMPTZ NOT NULL, proposal JSONB NOT NULL, basis JSONB NOT NULL CHECK(jsonb_typeof(basis)='object'),
 decision JSONB NOT NULL CHECK(jsonb_typeof(decision)='object'), use_receipt_id UUID,
 result JSONB NOT NULL CHECK(jsonb_typeof(result)='object'), reason TEXT NOT NULL CHECK(public.canonical_enterprise_role_v1_text(to_jsonb(reason),2000,FALSE)),
 request_key UUID NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest~'^[0-9a-f]{64}$'),
 request_document JSONB NOT NULL CHECK(jsonb_typeof(request_document)='object'),
 review_digest TEXT NOT NULL CHECK(length(review_digest)=64 AND review_digest~'^[0-9a-f]{64}$'),
 authority_binding TEXT NOT NULL CHECK(length(authority_binding)=64 AND authority_binding~'^[0-9a-f]{64}$'),
 actor_user_id UUID NOT NULL, actor_session_id UUID NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,delegation_id,revision), UNIQUE(organization_id,id), UNIQUE(organization_id,delegation_id,id),
 UNIQUE(organization_id,request_key), UNIQUE(organization_id,organization_revision),
 FOREIGN KEY(organization_id,delegation_id,previous_id) REFERENCES public.canonical_enterprise_delegation_revisions_v1(organization_id,delegation_id,id),
 FOREIGN KEY(organization_id,issuer_assignment_id,issuer_assignment_revision_id) REFERENCES public.canonical_enterprise_assignment_revisions_v1(organization_id,assignment_id,id),
 FOREIGN KEY(organization_id,recipient_assignment_id,recipient_assignment_revision_id) REFERENCES public.canonical_enterprise_assignment_revisions_v1(organization_id,assignment_id,id),
 FOREIGN KEY(organization_id,use_receipt_id) REFERENCES public.canonical_enterprise_assignment_uses_v1(organization_id,id),
 CHECK(issuer_user_id<>recipient_user_id), CHECK(issuer_membership_id<>recipient_membership_id),
 CHECK((action='execute')=(use_receipt_id IS NOT NULL)),
 CHECK(public.canonical_enterprise_delegation_v1_revision(revision,action,state,previous_id,previous_digest)),
 CHECK(public.canonical_enterprise_delegation_v1_columns(proposal,issuer_assignment_id,issuer_assignment_revision_id,recipient_user_id,recipient_membership_id,recipient_assignment_id,recipient_assignment_revision_id,expires_at))
);
CREATE INDEX canonical_enterprise_delegation_revisions_v1_latest ON public.canonical_enterprise_delegation_revisions_v1(organization_id,delegation_id,revision DESC);

CREATE FUNCTION public.canonical_enterprise_delegation_v1_immutable()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Delegation history is immutable' USING ERRCODE='42501'; END $$;
CREATE TRIGGER canonical_enterprise_delegation_revisions_v1_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON public.canonical_enterprise_delegation_revisions_v1
 FOR EACH STATEMENT EXECUTE FUNCTION public.canonical_enterprise_delegation_v1_immutable();
-- Only the NEW table gets a fence trigger; existing292 sources/catalog remain exact.
CREATE TRIGGER canonical_enterprise_delegation_v1_assignment_fence AFTER INSERT ON public.canonical_enterprise_delegation_revisions_v1
 FOR EACH ROW EXECUTE FUNCTION public.canonical_enterprise_assignment_v1_touch();
ALTER TABLE public.canonical_enterprise_delegation_revisions_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.canonical_enterprise_delegation_revisions_v1 FORCE ROW LEVEL SECURITY;
CREATE POLICY canonical_enterprise_delegation_revisions_v1_tenant ON public.canonical_enterprise_delegation_revisions_v1
 USING(organization_id::TEXT=current_setting('northstar.enterprise_delegation_company_id',TRUE))
 WITH CHECK(organization_id::TEXT=current_setting('northstar.enterprise_delegation_company_id',TRUE));

CREATE FUNCTION public.canonical_enterprise_delegation_v1_authority(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB;
BEGIN
 authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,FALSE,locked);
 IF role_value NOT IN('owner','admin') THEN RAISE EXCEPTION 'Delegation authority unavailable' USING ERRCODE='42501'; END IF;
 PERFORM set_config('northstar.enterprise_delegation_company_id',org::TEXT,TRUE);
 RETURN jsonb_build_object('contract','northstar.enterprise.delegation-authority.v1','subject',authority->'subject',
  'binding',public.canonical_enterprise_role_v1_digest(jsonb_build_array('northstar.enterprise.delegation-authority.v1',authority->>'binding')));
END $$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_ceiling(org UUID,person JSONB,scope JSONB,operation JSONB,locked BOOLEAN,check_locations BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE head public.canonical_enterprise_assignment_revisions_v1%ROWTYPE; subject JSONB; grantor JSONB; role_head JSONB; requirement JSONB;
BEGIN
 IF public.canonical_enterprise_delegation_v1_person(person) IS NOT TRUE OR locked IS NULL OR check_locations IS NULL THEN RAISE EXCEPTION 'Delegation person invalid' USING ERRCODE='22023'; END IF;
 subject:=public.canonical_enterprise_assignment_v1_subject(org,(person->>'actorUserId')::UUID,(person->>'membershipId')::UUID,locked);
 IF subject->>'role' NOT IN('owner','admin') THEN RAISE EXCEPTION 'Delegation fixed authority unavailable' USING ERRCODE='42501'; END IF;
 SELECT * INTO head FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND assignment_id=(person->>'assignmentId')::UUID ORDER BY revision DESC LIMIT 1;
 IF head.id IS NULL OR head.state<>'granted' OR head.expires_at<=clock_timestamp() OR head.recipient_user_id<>(person->>'actorUserId')::UUID
  OR head.recipient_membership_id<>(person->>'membershipId')::UUID OR person->'assignmentPin' IS DISTINCT FROM jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest)
  OR subject IS DISTINCT FROM head.grant_basis->'recipient' THEN RAISE EXCEPTION 'Current delegation assignment unavailable' USING ERRCODE='42501'; END IF;
 grantor:=public.canonical_enterprise_assignment_v1_subject(org,(head.grant_basis#>>'{grantor,actorUserId}')::UUID,(head.grant_basis#>>'{grantor,membershipId}')::UUID,locked);
 IF grantor->>'role'<>'owner' OR grantor IS DISTINCT FROM head.grant_basis->'grantor' THEN RAISE EXCEPTION 'Current delegation granting ceiling unavailable' USING ERRCODE='42501'; END IF;
 role_head:=public.canonical_enterprise_assignment_v1_role(org,head.role_id,head.grant_document->'rolePin');
 SELECT value INTO requirement FROM jsonb_array_elements(public.canonical_enterprise_role_v1_catalogue())t(value) WHERE value->'operation'=operation
  AND value#>>'{operation,path}'='/api/enterprise/locations/commit';
 IF requirement IS NULL OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(head.grant_document->'requirements')t(value) WHERE value=requirement)
  OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(role_head#>'{definition,requirements}')t(value) WHERE value=requirement)
  OR (head.grant_document#>>'{scope,kind}'<>'company' AND (scope->>'kind'<>'locations' OR NOT (head.grant_document#>'{scope,locationIds}') @> (scope->'locationIds'))) THEN
  RAISE EXCEPTION 'Delegation exceeds exact assignment ceiling' USING ERRCODE='42501'; END IF;
 IF check_locations THEN PERFORM public.canonical_enterprise_assignment_v1_locations(org,head.grant_document->'scope'); END IF;
 RETURN jsonb_build_object('subject',subject,'grantor',grantor,'assignmentId',head.assignment_id,'assignmentPin',person->'assignmentPin',
  'roleId',head.role_id,'rolePin',head.grant_document->'rolePin','scope',head.grant_document->'scope',
  'expiresAt',to_char(head.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END $$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_live(head public.canonical_enterprise_delegation_revisions_v1,locked BOOLEAN,check_locations BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE issuer JSONB; recipient JSONB; authority JSONB; spec JSONB;
BEGIN
 IF head.id IS NULL OR head.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Delegated intent expired or unavailable' USING ERRCODE='42501'; END IF;
 spec:=head.proposal->'issuerAssignment'||jsonb_build_object('actorUserId',head.issuer_user_id,'membershipId',head.issuer_membership_id);
 issuer:=public.canonical_enterprise_delegation_v1_ceiling(head.organization_id,spec,head.proposal->'scope',head.proposal->'operation',locked,check_locations);
 recipient:=public.canonical_enterprise_delegation_v1_ceiling(head.organization_id,head.proposal->'recipient',head.proposal->'scope',head.proposal->'operation',locked,check_locations);
 authority:=public.canonical_enterprise_delegation_v1_authority(head.organization_id,head.issuer_user_id,'owner',head.issuer_session_id,NULL,locked);
 IF issuer->'subject' IS DISTINCT FROM authority->'subject' OR issuer IS DISTINCT FROM head.basis->'issuer' OR recipient IS DISTINCT FROM head.basis->'recipient'
  OR authority->>'binding' IS DISTINCT FROM head.basis->>'issuerAuthorityBinding' THEN RAISE EXCEPTION 'Delegating authority changed' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('issuer',issuer,'recipient',recipient);
END $$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_approvals(head public.canonical_enterprise_delegation_revisions_v1,locked BOOLEAN,check_locations BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE spec JSONB; person_basis JSONB; authority JSONB; decision public.canonical_enterprise_delegation_revisions_v1%ROWTYPE; valid BOOLEAN; result JSONB:='[]'::JSONB;
BEGIN
 FOR spec IN SELECT value FROM jsonb_array_elements(head.proposal->'approvers') LOOP
  SELECT * INTO decision FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=head.organization_id AND delegation_id=head.delegation_id
   AND actor_user_id=(spec->>'actorUserId')::UUID AND action='approve' ORDER BY revision DESC LIMIT 1;
  IF decision.id IS NULL THEN CONTINUE; END IF;
  valid:=TRUE;
  BEGIN
   person_basis:=public.canonical_enterprise_delegation_v1_ceiling(head.organization_id,spec,head.proposal->'scope',head.proposal->'operation',locked,check_locations);
   authority:=public.canonical_enterprise_delegation_v1_authority(head.organization_id,decision.actor_user_id,person_basis#>>'{subject,role}',decision.actor_session_id,NULL,locked);
   IF person_basis IS DISTINCT FROM decision.decision->'person' OR authority->>'binding' IS DISTINCT FROM decision.decision->>'authorityBinding' THEN valid:=FALSE; END IF;
  EXCEPTION WHEN insufficient_privilege OR no_data_found OR invalid_parameter_value THEN valid:=FALSE;
  END;
  IF valid THEN result:=result||jsonb_build_array(jsonb_build_object('actorUserId',decision.actor_user_id,'sessionId',decision.actor_session_id,
   'pin',jsonb_build_object('id',decision.id,'revision',decision.revision,'digest',decision.digest))); END IF;
 END LOOP;
 RETURN jsonb_build_object('count',jsonb_array_length(result),'threshold',head.proposal->'threshold','approvals',result);
END $$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_projection(r public.canonical_enterprise_delegation_revisions_v1)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('delegationId',r.delegation_id,'pin',jsonb_build_object('id',r.id,'revision',r.revision,'digest',r.digest),
  'action',r.action,'state',r.state,'proposal',r.proposal,'issuerUserId',r.issuer_user_id,'actorUserId',r.actor_user_id,
  'reason',r.reason,'useReceiptId',r.use_receipt_id,'recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'authorization','not_evaluated','notReusable',TRUE)
$$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_plan(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,authority JSONB,body JSONB,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE head public.canonical_enterprise_delegation_revisions_v1%ROWTYPE; previous JSONB; proposal JSONB; source JSONB; intent_plan JSONB; upstream JSONB;
 issuer JSONB; recipient JSONB; persons JSONB:='[]'::JSONB; item JSONB; person_basis JSONB; decision JSONB; approvals JSONB; result JSONB;
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','action','delegationId','expected','proposal','reason','authorityBinding'])
  AND octet_length(body::TEXT)<=131072 AND body->>'contract'='northstar.enterprise.delegation-governance.v1'
  AND body->>'action' IN('issue','approve','reject','cancel','execute') AND jsonb_typeof(body->'delegationId')='string'
  AND public.canonical_enterprise_role_v1_uuid(body->>'delegationId') AND public.canonical_enterprise_role_v1_pin(body->'expected',body->>'action'='issue')
  AND public.canonical_enterprise_role_v1_text(body->'reason',2000,FALSE) AND jsonb_typeof(body->'authorityBinding')='string'
  AND (body->>'authorityBinding')~'^[0-9a-f]{64}$') IS NOT TRUE THEN RAISE EXCEPTION 'Delegation request invalid' USING ERRCODE='22023'; END IF;
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Delegation authority changed' USING ERRCODE='40001'; END IF;
 SELECT * INTO head FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org AND delegation_id=(body->>'delegationId')::UUID ORDER BY revision DESC LIMIT 1;
 previous:=CASE WHEN head.id IS NULL THEN jsonb_build_object('id',NULL,'revision',0,'digest',NULL) ELSE jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest) END;
 IF body->'expected' IS DISTINCT FROM previous THEN RAISE EXCEPTION 'Delegation head changed' USING ERRCODE='40001'; END IF;
 IF head.id IS NOT NULL AND body->>'action'='issue' THEN RAISE EXCEPTION 'Delegation identity already exists' USING ERRCODE='40001'; END IF;
 IF head.id IS NULL AND body->>'action'<>'issue' THEN RAISE EXCEPTION 'Delegation unavailable' USING ERRCODE='P0002'; END IF;
 IF head.id IS NOT NULL AND head.state<>'open' THEN RAISE EXCEPTION 'Delegation terminal state' USING ERRCODE='22023'; END IF;
 decision:=jsonb_build_object('authorityBinding',authority->>'binding','actorUserId',actor,'sessionId',session_value);
 IF body->>'action'='issue' THEN
  proposal:=body->'proposal';
  IF role_value<>'owner' OR public.canonical_enterprise_delegation_v1_proposal(proposal) IS NOT TRUE OR (body#>>'{expected,revision}')::INTEGER<>0
   OR proposal#>>'{recipient,actorUserId}'=actor::TEXT OR proposal#>>'{recipient,membershipId}'=authority#>>'{subject,membershipId}'
   OR (proposal->>'expiresAt')::TIMESTAMPTZ<=clock_timestamp() THEN RAISE EXCEPTION 'Explicit bounded delegation invalid' USING ERRCODE='42501'; END IF;
  issuer:=public.canonical_enterprise_delegation_v1_ceiling(org,proposal->'issuerAssignment'||jsonb_build_object('actorUserId',actor,'membershipId',authority#>'{subject,membershipId}'),proposal->'scope',proposal->'operation',locked,TRUE);
  recipient:=public.canonical_enterprise_delegation_v1_ceiling(org,proposal->'recipient',proposal->'scope',proposal->'operation',locked,TRUE);
  IF (proposal->>'expiresAt')::TIMESTAMPTZ>(issuer->>'expiresAt')::TIMESTAMPTZ OR (proposal->>'expiresAt')::TIMESTAMPTZ>(recipient->>'expiresAt')::TIMESTAMPTZ THEN
   RAISE EXCEPTION 'Delegation expiry exceeds granting ceiling' USING ERRCODE='42501'; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(proposal->'approvers') LOOP
   IF item->>'actorUserId'=actor::TEXT OR item->>'membershipId'=authority#>>'{subject,membershipId}' THEN RAISE EXCEPTION 'Issuer cannot self approve' USING ERRCODE='42501'; END IF;
   person_basis:=public.canonical_enterprise_delegation_v1_ceiling(org,item,proposal->'scope',proposal->'operation',locked,TRUE); persons:=persons||jsonb_build_array(person_basis);
  END LOOP;
  upstream:=public.canonical_enterprise_location_v1_preview(org,actor,role_value,session_value,csrf,proposal->'request');
  intent_plan:=(upstream->'plan')-'reviewDigest';
  source:=jsonb_build_object('issuer',issuer,'recipient',recipient,'approvers',persons,'issuerSessionId',session_value,'issuerAuthorityBinding',authority->>'binding','intentPlan',intent_plan);
 ELSIF body->>'action'='cancel' THEN
  IF body->'proposal'<>'null'::JSONB OR role_value<>'owner' OR actor<>head.issuer_user_id OR (authority#>>'{subject,membershipId}')::UUID<>head.issuer_membership_id THEN
   RAISE EXCEPTION 'Only current issuer can cancel' USING ERRCODE='42501'; END IF;
  proposal:=head.proposal; source:=head.basis;
 ELSE
  IF body->'proposal'<>'null'::JSONB THEN RAISE EXCEPTION 'Delegated intent cannot be replaced' USING ERRCODE='22023'; END IF;
  proposal:=head.proposal; source:=head.basis;
  PERFORM public.canonical_enterprise_delegation_v1_live(head,locked,TRUE);
  IF body->>'action' IN('approve','reject') THEN
   SELECT value INTO item FROM jsonb_array_elements(proposal->'approvers')t(value) WHERE value->>'actorUserId'=actor::TEXT AND value->>'membershipId'=authority#>>'{subject,membershipId}';
   IF item IS NULL OR actor IN(head.issuer_user_id,head.recipient_user_id) THEN RAISE EXCEPTION 'Distinct named approver required' USING ERRCODE='42501'; END IF;
   person_basis:=public.canonical_enterprise_delegation_v1_ceiling(org,item,proposal->'scope',proposal->'operation',locked,TRUE);
   IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(source->'approvers')t(value) WHERE value=person_basis) THEN RAISE EXCEPTION 'Approver source changed' USING ERRCODE='42501'; END IF;
   decision:=decision||jsonb_build_object('person',person_basis);
  ELSE
   IF actor<>head.recipient_user_id OR (authority#>>'{subject,membershipId}')::UUID<>head.recipient_membership_id THEN RAISE EXCEPTION 'Exact delegated executor required' USING ERRCODE='42501'; END IF;
   approvals:=public.canonical_enterprise_delegation_v1_approvals(head,locked,TRUE);
   IF (approvals->>'count')::INTEGER<(proposal->>'threshold')::INTEGER THEN RAISE EXCEPTION 'Distinct current approval threshold unmet' USING ERRCODE='42501'; END IF;
   decision:=decision||jsonb_build_object('approvals',approvals,'person',source->'recipient');
  END IF;
  upstream:=public.canonical_enterprise_location_v1_preview(org,actor,role_value,session_value,csrf,proposal->'request');
  IF (upstream->'plan')-'reviewDigest' IS DISTINCT FROM source->'intentPlan' THEN RAISE EXCEPTION 'Approved operation source changed' USING ERRCODE='40001'; END IF;
 END IF;
 result:=jsonb_build_object('contract','northstar.enterprise.delegation-review.v1','delegationId',body->'delegationId','previous',previous,'action',body->'action',
  'proposal',proposal,'basis',source,'decision',decision,'reason',body->'reason','authorityBinding',authority->>'binding','operationReview',CASE WHEN body->>'action'='execute' THEN upstream->'review' ELSE 'null'::JSONB END);
 RETURN result||jsonb_build_object('reviewDigest',public.canonical_enterprise_role_v1_digest(result));
END $$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_read(org UUID,actor UUID,role_value TEXT,session_value UUID,delegation_value UUID,mode TEXT,before_revision INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; head public.canonical_enterprise_delegation_revisions_v1%ROWTYPE; result JSONB; total BIGINT;
BEGIN
 authority:=public.canonical_enterprise_delegation_v1_authority(org,actor,role_value,session_value,NULL,FALSE);
 IF mode IS NULL OR mode NOT IN('all','mine','history') OR (mode='all' AND role_value<>'owner') THEN RAISE EXCEPTION 'Delegation read scope unavailable' USING ERRCODE='42501'; END IF;
 IF mode='history' THEN
  IF delegation_value IS NULL OR (before_revision IS NOT NULL AND before_revision<1) THEN RAISE EXCEPTION 'Delegation cursor invalid' USING ERRCODE='22023'; END IF;
  SELECT * INTO head FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org AND delegation_id=delegation_value ORDER BY revision DESC LIMIT 1;
  IF head.id IS NULL OR (role_value<>'owner' AND actor NOT IN(head.issuer_user_id,head.recipient_user_id)
   AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(head.proposal->'approvers')t(value) WHERE value->>'actorUserId'=actor::TEXT)) THEN
   RAISE EXCEPTION 'Delegation unavailable' USING ERRCODE='P0002'; END IF;
  SELECT COALESCE(jsonb_agg(public.canonical_enterprise_delegation_v1_projection(r) ORDER BY r.revision DESC),'[]'::JSONB) INTO result
   FROM(SELECT * FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org AND delegation_id=delegation_value
    AND (before_revision IS NULL OR revision<before_revision) ORDER BY revision DESC LIMIT 100)r;
  RETURN jsonb_build_object('contract','northstar.enterprise.delegation-governance.v1','authority',authority,'history',result,'authorization','not_evaluated');
 END IF;
 IF delegation_value IS NOT NULL OR before_revision IS NOT NULL THEN RAISE EXCEPTION 'Delegation read cursor invalid' USING ERRCODE='22023'; END IF;
 WITH heads AS(SELECT DISTINCT ON(delegation_id) * FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org
  AND (mode='all' OR actor IN(issuer_user_id,recipient_user_id) OR EXISTS(SELECT 1 FROM jsonb_array_elements(proposal->'approvers')t(value) WHERE value->>'actorUserId'=actor::TEXT)) ORDER BY delegation_id,revision DESC)
 SELECT count(*) INTO total FROM heads;
 WITH heads AS(SELECT DISTINCT ON(delegation_id) * FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org
  AND (mode='all' OR actor IN(issuer_user_id,recipient_user_id) OR EXISTS(SELECT 1 FROM jsonb_array_elements(proposal->'approvers')t(value) WHERE value->>'actorUserId'=actor::TEXT)) ORDER BY delegation_id,revision DESC)
 SELECT COALESCE(jsonb_agg(public.canonical_enterprise_delegation_v1_projection(r) ORDER BY r.delegation_id),'[]'::JSONB) INTO result FROM(SELECT * FROM heads ORDER BY delegation_id LIMIT 1000)r;
 RETURN jsonb_build_object('contract','northstar.enterprise.delegation-governance.v1','authority',authority,'delegations',result,'total',total,'truncated',total>1000,'authorization','not_evaluated');
END $$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_preview(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; plan JSONB;
BEGIN
 IF csrf IS NULL THEN RAISE EXCEPTION 'Delegation review authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_delegation_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 plan:=public.canonical_enterprise_delegation_v1_plan(org,actor,role_value,session_value,csrf,authority,body,FALSE);
 RETURN jsonb_build_object('contract','northstar.enterprise.delegation-review.v1','plan',plan,
  'review',jsonb_build_object('contract','northstar.enterprise.delegation-review.v1','digest',plan->'reviewDigest','confirmed',FALSE),
  'operationReview',plan->'operationReview','authorization','not_evaluated');
END $$;

CREATE FUNCTION public.canonical_enterprise_delegation_v1_commit(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,request_value UUID,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; prior public.canonical_enterprise_delegation_revisions_v1%ROWTYPE; head public.canonical_enterprise_delegation_revisions_v1%ROWTYPE;
 stored public.canonical_enterprise_delegation_revisions_v1%ROWTYPE; core JSONB; plan JSONB; proposal JSONB; source JSONB; operation JSONB;
 request_hash TEXT; inner_packet JSONB; assignment_authority JSONB; approvals JSONB; result JSONB; ordinal_value INTEGER; moment TIMESTAMPTZ; new_id UUID; row_hash TEXT;
BEGIN
 IF csrf IS NULL OR request_value IS NULL THEN RAISE EXCEPTION 'Delegation transaction authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_delegation_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','action','delegationId','expected','proposal','reason','authorityBinding','review','operationReview'])
  AND octet_length(body::TEXT)<=131072 AND public.canonical_enterprise_role_v1_keys(body->'review',ARRAY['contract','digest','confirmed'])
  AND body#>>'{review,contract}'='northstar.enterprise.delegation-review.v1' AND body#>'{review,confirmed}'='true'::JSONB
  AND jsonb_typeof(body#>'{review,digest}')='string' AND (body#>>'{review,digest}')~'^[0-9a-f]{64}$'
  AND ((body->>'action'='execute' AND public.canonical_enterprise_role_v1_keys(body->'operationReview',ARRAY['contract','digest','confirmed'])
    AND body#>>'{operationReview,contract}'='northstar.enterprise.location-review.v1' AND body#>'{operationReview,confirmed}'='true'::JSONB
    AND jsonb_typeof(body#>'{operationReview,digest}')='string' AND (body#>>'{operationReview,digest}')~'^[0-9a-f]{64}$')
   OR (body->>'action'<>'execute' AND body->'operationReview'='null'::JSONB))) IS NOT TRUE THEN
  RAISE EXCEPTION 'Explicit governance and upstream review required' USING ERRCODE='22023'; END IF;
 PERFORM public.canonical_enterprise_assignment_v1_fence(org);
 authority:=public.canonical_enterprise_delegation_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Delegation session binding changed' USING ERRCODE='40001'; END IF;
 request_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org AND request_key=request_value;
 IF prior.id IS NOT NULL THEN
  IF prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value THEN RAISE EXCEPTION 'Delegation key already used' USING ERRCODE='40001'; END IF;
  IF prior.action='execute' THEN
   SELECT * INTO head FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org AND delegation_id=prior.delegation_id ORDER BY revision DESC LIMIT 1;
   IF head.id<>prior.id OR actor<>head.recipient_user_id THEN RAISE EXCEPTION 'Execution receipt state changed' USING ERRCODE='40001'; END IF;
   PERFORM public.canonical_enterprise_delegation_v1_live(head,TRUE,TRUE);
   approvals:=public.canonical_enterprise_delegation_v1_approvals(head,TRUE,TRUE);
   IF (approvals->>'count')::INTEGER<(head.proposal->>'threshold')::INTEGER THEN RAISE EXCEPTION 'Current approvals unavailable for recovery' USING ERRCODE='42501'; END IF;
   assignment_authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
   inner_packet:=jsonb_build_object('contract','northstar.enterprise.assignment-use.v1','assignmentId',head.proposal#>'{recipient,assignmentId}',
    'expected',head.proposal#>'{recipient,assignmentPin}','authorityBinding',assignment_authority->>'binding','scope',head.basis#>'{recipient,scope}',
    'operation',head.proposal->'operation','request',head.proposal->'request'||jsonb_build_object('review',body->'operationReview'));
   operation:=public.canonical_enterprise_assignment_v1_use(org,actor,role_value,session_value,csrf,request_value,inner_packet);
   IF operation#>>'{useReceipt,id}' IS DISTINCT FROM prior.use_receipt_id::TEXT THEN RAISE EXCEPTION 'Execution provenance changed' USING ERRCODE='40001'; END IF;
  END IF;
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_delegation_v1_projection(prior),'operation',operation,
   'operationExecuted',prior.action='execute','authorization','not_evaluated');
 END IF;
 core:=body-'review'-'operationReview';
 plan:=public.canonical_enterprise_delegation_v1_plan(org,actor,role_value,session_value,csrf,authority,core,TRUE);
 IF body#>>'{review,digest}' IS DISTINCT FROM plan->>'reviewDigest' THEN RAISE EXCEPTION 'Delegation review changed' USING ERRCODE='40001'; END IF;
 proposal:=plan->'proposal'; source:=plan->'basis';
 IF body->>'action'='execute' THEN
  IF body#>>'{operationReview,digest}' IS DISTINCT FROM plan#>>'{operationReview,digest}' THEN RAISE EXCEPTION 'Upstream review changed' USING ERRCODE='40001'; END IF;
  -- A new governance identity never adopts an old292/290 key, even with an identical inner envelope.
  IF EXISTS(SELECT 1 FROM public.canonical_enterprise_assignment_uses_v1 WHERE organization_id=org AND request_key=request_value)
   OR EXISTS(SELECT 1 FROM public.canonical_enterprise_location_revisions_v1 WHERE organization_id=org AND request_key=request_value) THEN
   RAISE EXCEPTION 'Governance key cannot adopt existing effect provenance' USING ERRCODE='40001'; END IF;
  assignment_authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
  inner_packet:=jsonb_build_object('contract','northstar.enterprise.assignment-use.v1','assignmentId',proposal#>'{recipient,assignmentId}',
   'expected',proposal#>'{recipient,assignmentPin}','authorityBinding',assignment_authority->>'binding','scope',source#>'{recipient,scope}',
   'operation',proposal->'operation','request',proposal->'request'||jsonb_build_object('review',body->'operationReview'));
  operation:=public.canonical_enterprise_assignment_v1_use(org,actor,role_value,session_value,csrf,request_value,inner_packet);
  IF operation->>'operationExecuted'<>'true' OR operation#>>'{useReceipt,id}' IS NULL THEN RAISE EXCEPTION 'Canonical delegated effect unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 SELECT COALESCE(max(organization_revision),0) INTO ordinal_value FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org;
 IF ordinal_value=2147483647 THEN RAISE EXCEPTION 'Company governance history bound reached' USING ERRCODE='54000'; END IF;
 ordinal_value:=ordinal_value+1;moment:=clock_timestamp();new_id:=gen_random_uuid();
 result:=jsonb_build_object('operation',operation,'operationExecuted',body->>'action'='execute','authorization','not_evaluated');
 row_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'id',new_id,'organizationRevision',ordinal_value,'plan',plan,
  'requestDigest',request_hash,'result',result,'actorUserId',actor,'sessionId',session_value,'recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
 INSERT INTO public.canonical_enterprise_delegation_revisions_v1(organization_id,delegation_id,revision,organization_revision,id,previous_id,previous_digest,action,state,
  issuer_user_id,issuer_membership_id,issuer_session_id,issuer_assignment_id,issuer_assignment_revision_id,
  recipient_user_id,recipient_membership_id,recipient_assignment_id,recipient_assignment_revision_id,expires_at,proposal,basis,decision,use_receipt_id,result,reason,
  request_key,request_digest,request_document,review_digest,authority_binding,actor_user_id,actor_session_id,recorded_at,digest)
 VALUES(org,(plan->>'delegationId')::UUID,(plan#>>'{previous,revision}')::INTEGER+1,ordinal_value,new_id,(plan#>>'{previous,id}')::UUID,plan#>>'{previous,digest}',
  body->>'action',CASE body->>'action' WHEN 'issue' THEN 'open' WHEN 'approve' THEN 'open' WHEN 'reject' THEN 'rejected' WHEN 'cancel' THEN 'cancelled' ELSE 'executed' END,
  (source#>>'{issuer,subject,actorUserId}')::UUID,(source#>>'{issuer,subject,membershipId}')::UUID,(source->>'issuerSessionId')::UUID,
  (proposal#>>'{issuerAssignment,assignmentId}')::UUID,(proposal#>>'{issuerAssignment,assignmentPin,id}')::UUID,
  (proposal#>>'{recipient,actorUserId}')::UUID,(proposal#>>'{recipient,membershipId}')::UUID,(proposal#>>'{recipient,assignmentId}')::UUID,(proposal#>>'{recipient,assignmentPin,id}')::UUID,
  (proposal->>'expiresAt')::TIMESTAMPTZ,proposal,source,plan->'decision',(operation#>>'{useReceipt,id}')::UUID,result,core->>'reason',request_value,request_hash,body,
  plan->>'reviewDigest',authority->>'binding',actor,session_value,moment,row_hash) RETURNING * INTO stored;
 PERFORM public.canonical_enterprise_delegation_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
 IF stored.action='execute' THEN
  -- Own legitimate transfer may terminally change a location. Current identity,
  -- ceiling and expiry still apply, while NEXT use/replay checks locations again.
  PERFORM public.canonical_enterprise_delegation_v1_live(stored,TRUE,FALSE);
  approvals:=public.canonical_enterprise_delegation_v1_approvals(stored,TRUE,FALSE);
  IF (approvals->>'count')::INTEGER<(proposal->>'threshold')::INTEGER THEN RAISE EXCEPTION 'Approvals expired during execution' USING ERRCODE='42501'; END IF;
 ELSIF stored.action NOT IN('cancel') AND stored.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Delegation expired during commit' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_delegation_v1_projection(stored),'operation',operation,
  'operationExecuted',stored.action='execute','authorization','not_evaluated');
END $$;

REVOKE ALL ON TABLE public.canonical_enterprise_delegation_revisions_v1 FROM PUBLIC;
DO $revoke$
DECLARE f RECORD; runtime_role TEXT:=current_setting('northstar.runtime_role',TRUE);
BEGIN
 FOR f IN SELECT oid::regprocedure AS identity FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'canonical_enterprise_delegation_v1_%' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',f.identity);
  IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.identity,runtime_role); END IF;
 END LOOP;
 IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON TABLE public.canonical_enterprise_delegation_revisions_v1 FROM %I',runtime_role); END IF;
END $revoke$;
