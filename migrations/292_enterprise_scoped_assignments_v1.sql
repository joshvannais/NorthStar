-- Mission29 2C: explicit assignments are additional bounds, never fixed-role replacements.
-- No historical authority/operational record is adopted, reassigned or rewritten.
LOCK TABLE public.canonical_enterprise_location_revisions_v1,public.canonical_enterprise_role_revisions_v1 IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_scope(v JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE item JSONB; prior TEXT:=NULL;
BEGIN
 IF public.canonical_enterprise_role_v1_keys(v,ARRAY['kind']) AND v->>'kind'='company' THEN RETURN TRUE; END IF;
 IF (public.canonical_enterprise_role_v1_keys(v,ARRAY['kind','locationIds']) AND v->>'kind'='locations'
   AND jsonb_typeof(v->'locationIds')='array' AND jsonb_array_length(v->'locationIds') BETWEEN 1 AND 32) IS NOT TRUE THEN RETURN FALSE; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(v->'locationIds') LOOP
  IF (jsonb_typeof(item)='string' AND public.canonical_enterprise_role_v1_uuid(item#>>'{}') AND
    (prior IS NULL OR (item#>>'{}') COLLATE "C">prior COLLATE "C")) IS NOT TRUE THEN RETURN FALSE; END IF;
  prior:=item#>>'{}';
 END LOOP;
 RETURN TRUE;
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_grant(v JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE item JSONB; ordinal BIGINT; expiry TIMESTAMPTZ;
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(v,ARRAY['actorUserId','membershipId','roleId','rolePin','requirements','scope','expiresAt'])
   AND jsonb_typeof(v->'actorUserId')='string' AND public.canonical_enterprise_role_v1_uuid(v->>'actorUserId')
   AND jsonb_typeof(v->'membershipId')='string' AND public.canonical_enterprise_role_v1_uuid(v->>'membershipId')
   AND jsonb_typeof(v->'roleId')='string' AND public.canonical_enterprise_role_v1_uuid(v->>'roleId')
   AND public.canonical_enterprise_role_v1_pin(v->'rolePin',FALSE)
   AND public.canonical_enterprise_role_v1_definition(jsonb_build_object('name','Explicit assignment references',
    'capabilityContract','northstar.enterprise.capability-contract.v1','requirements',v->'requirements'))
   AND public.canonical_enterprise_assignment_v1_scope(v->'scope') AND jsonb_typeof(v->'expiresAt')='string'
   AND (v->>'expiresAt')~'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.000Z$') IS NOT TRUE THEN RETURN FALSE; END IF;
 expiry:=(v->>'expiresAt')::TIMESTAMPTZ;
 IF to_char(expiry AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>v->>'expiresAt' THEN RETURN FALSE; END IF;
 IF v#>>'{scope,kind}'='locations' THEN
  FOR item IN SELECT value FROM jsonb_array_elements(v->'requirements') LOOP
   SELECT n INTO ordinal FROM jsonb_array_elements(public.canonical_enterprise_role_v1_catalogue()) WITH ORDINALITY t(value,n) WHERE value=item;
   IF ordinal IS NULL OR (ordinal<>5 AND ordinal<8) THEN RETURN FALSE; END IF;
  END LOOP;
 END IF;
 RETURN TRUE;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN FALSE;
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_revision(rev INTEGER,event TEXT,state_value TEXT,previous UUID,previous_hash TEXT)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT ((rev=1 AND event='grant' AND state_value='granted' AND previous IS NULL AND previous_hash IS NULL)
  OR (rev=2 AND event='revoke' AND state_value='revoked' AND previous IS NOT NULL AND previous_hash IS NOT NULL
    AND length(previous_hash)=64 AND previous_hash~'^[0-9a-f]{64}$')) IS TRUE
$$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_grant_columns(v JSONB,recipient UUID,membership_value UUID,role_value UUID,role_revision_value UUID,role_number INTEGER,role_hash TEXT,expires_value TIMESTAMPTZ)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.canonical_enterprise_assignment_v1_grant(v) IS NOT TRUE THEN RETURN FALSE; END IF;
 RETURN ((v->>'actorUserId')::UUID=recipient AND (v->>'membershipId')::UUID=membership_value AND (v->>'roleId')::UUID=role_value
  AND (v#>>'{rolePin,id}')::UUID=role_revision_value AND (v#>>'{rolePin,revision}')::INTEGER=role_number
  AND v#>>'{rolePin,digest}'=role_hash AND (v->>'expiresAt')::TIMESTAMPTZ=expires_value) IS TRUE;
END $$;

CREATE TABLE public.canonical_enterprise_assignment_fences_v1(
 organization_id UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE RESTRICT,
 revision BIGINT NOT NULL CHECK(revision>0)
);
CREATE TABLE public.canonical_enterprise_assignment_revisions_v1(
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 assignment_id UUID NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 organization_revision INTEGER NOT NULL CHECK(organization_revision>0),
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 previous_id UUID,
 previous_digest TEXT,
 action TEXT NOT NULL CHECK(action IN('grant','revoke')),
 state TEXT NOT NULL CHECK(state IN('granted','revoked')),
 recipient_user_id UUID NOT NULL,
 recipient_membership_id UUID NOT NULL,
 role_id UUID NOT NULL,
 role_revision_id UUID NOT NULL,
 role_revision INTEGER NOT NULL CHECK(role_revision>0),
 role_digest TEXT NOT NULL CHECK(length(role_digest)=64 AND role_digest~'^[0-9a-f]{64}$'),
 expires_at TIMESTAMPTZ NOT NULL,
 grant_document JSONB NOT NULL CHECK(public.canonical_enterprise_assignment_v1_grant(grant_document)),
 grant_basis JSONB NOT NULL CHECK(jsonb_typeof(grant_basis)='object'),
 reason TEXT NOT NULL CHECK(public.canonical_enterprise_role_v1_text(to_jsonb(reason),2000,FALSE)),
 request_key UUID NOT NULL,
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest~'^[0-9a-f]{64}$'),
 request_document JSONB NOT NULL CHECK(jsonb_typeof(request_document)='object'),
 review_digest TEXT NOT NULL CHECK(length(review_digest)=64 AND review_digest~'^[0-9a-f]{64}$'),
 authority_binding TEXT NOT NULL CHECK(length(authority_binding)=64 AND authority_binding~'^[0-9a-f]{64}$'),
 actor_user_id UUID NOT NULL,
 actor_session_id UUID NOT NULL,
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,assignment_id,revision),
 UNIQUE(organization_id,id), UNIQUE(organization_id,assignment_id,id),
 UNIQUE(organization_id,request_key), UNIQUE(organization_id,organization_revision),
 FOREIGN KEY(organization_id,assignment_id,previous_id) REFERENCES public.canonical_enterprise_assignment_revisions_v1(organization_id,assignment_id,id),
 FOREIGN KEY(organization_id,role_id,role_revision_id) REFERENCES public.canonical_enterprise_role_revisions_v1(organization_id,role_id,id),
 CHECK(public.canonical_enterprise_assignment_v1_revision(revision,action,state,previous_id,previous_digest)),
 CHECK(public.canonical_enterprise_assignment_v1_grant_columns(grant_document,recipient_user_id,recipient_membership_id,role_id,role_revision_id,role_revision,role_digest,expires_at))
);
CREATE INDEX canonical_enterprise_assignment_revisions_v1_latest ON public.canonical_enterprise_assignment_revisions_v1(organization_id,assignment_id,revision DESC);
CREATE INDEX canonical_enterprise_assignment_revisions_v1_recipient ON public.canonical_enterprise_assignment_revisions_v1(organization_id,recipient_user_id,assignment_id,revision DESC);

CREATE TABLE public.canonical_enterprise_assignment_uses_v1(
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 request_key UUID NOT NULL,
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 assignment_id UUID NOT NULL,
 assignment_revision_id UUID NOT NULL,
 assignment_revision INTEGER NOT NULL CHECK(assignment_revision>0),
 assignment_digest TEXT NOT NULL CHECK(length(assignment_digest)=64 AND assignment_digest~'^[0-9a-f]{64}$'),
 actor_user_id UUID NOT NULL,
 actor_session_id UUID NOT NULL,
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest~'^[0-9a-f]{64}$'),
 request_document JSONB NOT NULL CHECK(jsonb_typeof(request_document)='object'),
 location_revision_id UUID NOT NULL,
 result JSONB NOT NULL CHECK(jsonb_typeof(result)='object'),
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,request_key), UNIQUE(organization_id,id),
 FOREIGN KEY(organization_id,assignment_id,assignment_revision_id) REFERENCES public.canonical_enterprise_assignment_revisions_v1(organization_id,assignment_id,id),
 FOREIGN KEY(organization_id,location_revision_id) REFERENCES public.canonical_enterprise_location_revisions_v1(organization_id,id)
);

CREATE FUNCTION public.canonical_enterprise_assignment_v1_immutable()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Assignment history is immutable' USING ERRCODE='42501'; END $$;
CREATE TRIGGER canonical_enterprise_assignment_revisions_v1_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON public.canonical_enterprise_assignment_revisions_v1
 FOR EACH STATEMENT EXECUTE FUNCTION public.canonical_enterprise_assignment_v1_immutable();
CREATE TRIGGER canonical_enterprise_assignment_uses_v1_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON public.canonical_enterprise_assignment_uses_v1
 FOR EACH STATEMENT EXECUTE FUNCTION public.canonical_enterprise_assignment_v1_immutable();

DO $policy$
DECLARE table_name TEXT;
BEGIN
 FOREACH table_name IN ARRAY ARRAY['canonical_enterprise_assignment_fences_v1','canonical_enterprise_assignment_revisions_v1','canonical_enterprise_assignment_uses_v1'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',table_name);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',table_name);
  EXECUTE format('CREATE POLICY %I ON public.%I USING(organization_id::TEXT=current_setting(''northstar.enterprise_assignment_company_id'',TRUE)) WITH CHECK(organization_id::TEXT=current_setting(''northstar.enterprise_assignment_company_id'',TRUE))',table_name||'_tenant',table_name);
 END LOOP;
END $policy$;

-- Seed private governance counters only. No company/location/role is adopted or authorized.
DO $seed$
DECLARE company UUID;
BEGIN
 FOR company IN SELECT id FROM public.organizations LOOP
  PERFORM set_config('northstar.enterprise_assignment_company_id',company::TEXT,TRUE);
  INSERT INTO public.canonical_enterprise_assignment_fences_v1(organization_id,revision) VALUES(company,1);
 END LOOP;
END $seed$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_touch()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 PERFORM set_config('northstar.enterprise_assignment_company_id',NEW.organization_id::TEXT,TRUE);
 INSERT INTO public.canonical_enterprise_assignment_fences_v1(organization_id,revision) VALUES(NEW.organization_id,1)
 ON CONFLICT(organization_id) DO UPDATE SET revision=canonical_enterprise_assignment_fences_v1.revision+1;
 RETURN NEW;
END $$;
CREATE TRIGGER canonical_enterprise_assignment_v1_location_fence AFTER INSERT ON public.canonical_enterprise_location_revisions_v1
 FOR EACH ROW EXECUTE FUNCTION public.canonical_enterprise_assignment_v1_touch();
CREATE TRIGGER canonical_enterprise_assignment_v1_role_fence AFTER INSERT ON public.canonical_enterprise_role_revisions_v1
 FOR EACH ROW EXECUTE FUNCTION public.canonical_enterprise_assignment_v1_touch();
CREATE TRIGGER canonical_enterprise_assignment_v1_assignment_fence AFTER INSERT ON public.canonical_enterprise_assignment_revisions_v1
 FOR EACH ROW EXECUTE FUNCTION public.canonical_enterprise_assignment_v1_touch();

CREATE FUNCTION public.canonical_enterprise_assignment_v1_fence(org UUID)
RETURNS VOID LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' THEN RAISE EXCEPTION 'Assignment write isolation unavailable' USING ERRCODE='42501'; END IF;
 -- Match both inherited writers before taking their shared company fence.
 PERFORM pg_advisory_xact_lock(hashtextextended('northstar.enterprise.custom-role:'||org::TEXT,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('northstar.enterprise.location:'||org::TEXT,0));
 PERFORM 1 FROM public.organizations WHERE id=org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Assignment company unavailable' USING ERRCODE='42501'; END IF;
 PERFORM set_config('northstar.enterprise_assignment_company_id',org::TEXT,TRUE);
 -- An insert conflict or updated row after the snapshot forces a complete retry.
 INSERT INTO public.canonical_enterprise_assignment_fences_v1(organization_id,revision) VALUES(org,1) ON CONFLICT DO NOTHING;
 PERFORM revision FROM public.canonical_enterprise_assignment_fences_v1 WHERE organization_id=org FOR UPDATE;
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_projection(r public.canonical_enterprise_assignment_revisions_v1)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('assignmentId',r.assignment_id,'pin',jsonb_build_object('id',r.id,'revision',r.revision,'digest',r.digest),
  'state',r.state,'action',r.action,'grant',r.grant_document,'grantorUserId',r.grant_basis#>'{grantor,actorUserId}',
  'reason',r.reason,'actorUserId',r.actor_user_id,'recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'authorization','not_evaluated','notReusable',TRUE)
$$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_plan(org UUID,authority JSONB,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE head public.canonical_enterprise_assignment_revisions_v1%ROWTYPE; role_head JSONB; recipient JSONB; content JSONB; source JSONB;
 previous JSONB; basis JSONB; item JSONB; ordinal BIGINT; locked BOOLEAN:=current_setting('transaction_isolation')='serializable';
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','action','assignmentId','expected','grant','reason','authorityBinding'])
   AND octet_length(body::TEXT)<=131072 AND body->>'contract'='northstar.enterprise.assignment-lifecycle.v1'
   AND body->>'action' IN('grant','revoke') AND jsonb_typeof(body->'assignmentId')='string'
   AND public.canonical_enterprise_role_v1_uuid(body->>'assignmentId')
   AND public.canonical_enterprise_role_v1_pin(body->'expected',body->>'action'='grant')
   AND public.canonical_enterprise_role_v1_text(body->'reason',2000,FALSE)
   AND (body->>'reason')!~U&'[\0080-\009F\200B-\200F\202A-\202E\2060-\206F\FEFF]'
   AND jsonb_typeof(body->'authorityBinding')='string' AND (body->>'authorityBinding')~'^[0-9a-f]{64}$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Assignment request invalid' USING ERRCODE='22023'; END IF;
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Assignment authority changed' USING ERRCODE='40001'; END IF;
 SELECT * INTO head FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND assignment_id=(body->>'assignmentId')::UUID ORDER BY revision DESC LIMIT 1;
 previous:=CASE WHEN head.id IS NULL THEN jsonb_build_object('id',NULL,'revision',0,'digest',NULL) ELSE jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest) END;
 IF body->'expected' IS DISTINCT FROM previous THEN RAISE EXCEPTION 'Assignment head changed' USING ERRCODE='40001'; END IF;
 IF head.id IS NULL AND body->>'action'<>'grant' THEN RAISE EXCEPTION 'Assignment unavailable' USING ERRCODE='P0002'; END IF;
 IF head.id IS NOT NULL AND body->>'action'='grant' THEN RAISE EXCEPTION 'Assignment identity already exists' USING ERRCODE='40001'; END IF;
 IF head.state='revoked' THEN RAISE EXCEPTION 'Revoked assignment is terminal' USING ERRCODE='22023'; END IF;
 IF body->>'action'='grant' THEN
  content:=body->'grant';
  IF public.canonical_enterprise_assignment_v1_grant(content) IS NOT TRUE OR ((content->>'expiresAt')::TIMESTAMPTZ>clock_timestamp()) IS NOT TRUE THEN
   RAISE EXCEPTION 'Assignment grant invalid or expired' USING ERRCODE='22023'; END IF;
  recipient:=public.canonical_enterprise_assignment_v1_subject(org,(content->>'actorUserId')::UUID,(content->>'membershipId')::UUID,locked);
  role_head:=public.canonical_enterprise_assignment_v1_role(org,(content->>'roleId')::UUID,content->'rolePin');
  FOR item IN SELECT value FROM jsonb_array_elements(content->'requirements') LOOP
   IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(role_head#>'{definition,requirements}') t(value) WHERE value=item) THEN
    RAISE EXCEPTION 'Assignment exceeds current role revision' USING ERRCODE='42501'; END IF;
   SELECT n INTO ordinal FROM jsonb_array_elements(public.canonical_enterprise_role_v1_catalogue()) WITH ORDINALITY t(value,n) WHERE value=item;
   IF ordinal IS NULL OR (ordinal>3 AND recipient->>'role' NOT IN('owner','admin')) THEN
    RAISE EXCEPTION 'Assignment exceeds inherited fixed-role gates' USING ERRCODE='42501'; END IF;
  END LOOP;
  source:=jsonb_build_object('recipient',recipient,'grantor',authority->'subject','locations',public.canonical_enterprise_assignment_v1_locations(org,content->'scope'));
 ELSE
  IF body->'grant'<>'null'::JSONB THEN RAISE EXCEPTION 'Revocation cannot replace a grant' USING ERRCODE='22023'; END IF;
  content:=head.grant_document;source:=head.grant_basis;
 END IF;
 basis:=jsonb_build_object('contract','northstar.enterprise.assignment-review.v1','authority',authority->>'binding','assignmentId',body->'assignmentId',
  'previous',previous,'action',body->'action','grant',content,'grantBasis',source,'reason',body->'reason');
 RETURN basis||jsonb_build_object('reviewDigest',public.canonical_enterprise_role_v1_digest(basis));
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_read(org UUID,actor UUID,role_value TEXT,session_value UUID,assignment_value UUID,mode TEXT,before_revision INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; head public.canonical_enterprise_assignment_revisions_v1%ROWTYPE; result JSONB; total BIGINT;
BEGIN
 authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,NULL,FALSE,FALSE);
 IF mode IS NULL OR mode NOT IN('all','mine','history') THEN RAISE EXCEPTION 'Assignment read scope invalid' USING ERRCODE='22023'; END IF;
 IF mode='all' AND role_value NOT IN('owner','admin') THEN RAISE EXCEPTION 'Assignment catalogue authority unavailable' USING ERRCODE='42501'; END IF;
 IF mode='history' THEN
  IF assignment_value IS NULL OR (before_revision IS NOT NULL AND before_revision<1) THEN RAISE EXCEPTION 'Assignment history scope invalid' USING ERRCODE='22023'; END IF;
  SELECT * INTO head FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND assignment_id=assignment_value ORDER BY revision DESC LIMIT 1;
  IF head.id IS NULL OR (role_value NOT IN('owner','admin') AND head.recipient_user_id<>actor) THEN RAISE EXCEPTION 'Assignment unavailable' USING ERRCODE='P0002'; END IF;
  SELECT COALESCE(jsonb_agg(public.canonical_enterprise_assignment_v1_projection(r) ORDER BY r.revision DESC),'[]'::JSONB) INTO result
   FROM(SELECT * FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND assignment_id=assignment_value
    AND (before_revision IS NULL OR revision<before_revision) ORDER BY revision DESC LIMIT 100)r;
  RETURN jsonb_build_object('contract','northstar.enterprise.assignment-lifecycle.v1','authority',authority,'history',result,'authorization','not_evaluated');
 END IF;
 IF assignment_value IS NOT NULL OR before_revision IS NOT NULL THEN RAISE EXCEPTION 'Assignment catalogue scope invalid' USING ERRCODE='22023'; END IF;
 WITH heads AS(SELECT DISTINCT ON(assignment_id) * FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org
   AND (mode='all' OR recipient_user_id=actor) ORDER BY assignment_id,revision DESC) SELECT count(*) INTO total FROM heads;
 WITH heads AS(SELECT DISTINCT ON(assignment_id) * FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org
   AND (mode='all' OR recipient_user_id=actor) ORDER BY assignment_id,revision DESC)
 SELECT COALESCE(jsonb_agg(public.canonical_enterprise_assignment_v1_projection(r) ORDER BY r.assignment_id),'[]'::JSONB) INTO result FROM(SELECT * FROM heads ORDER BY assignment_id LIMIT 1000)r;
 RETURN jsonb_build_object('contract','northstar.enterprise.assignment-lifecycle.v1','authority',authority,'assignments',result,'total',total,'truncated',total>1000,'authorization','not_evaluated');
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_preview(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; plan JSONB;
BEGIN
 IF csrf IS NULL THEN RAISE EXCEPTION 'Assignment review authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,TRUE,FALSE);
 plan:=public.canonical_enterprise_assignment_v1_plan(org,authority,body);
 RETURN jsonb_build_object('contract','northstar.enterprise.assignment-review.v1','plan',plan,'review',
  jsonb_build_object('contract','northstar.enterprise.assignment-review.v1','digest',plan->'reviewDigest','confirmed',FALSE),'authorization','not_evaluated');
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_commit(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,request_value UUID,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; prior public.canonical_enterprise_assignment_revisions_v1%ROWTYPE; stored public.canonical_enterprise_assignment_revisions_v1%ROWTYPE;
 core JSONB; plan JSONB; content JSONB; request_hash TEXT; ordinal_value INTEGER; new_id UUID; moment TIMESTAMPTZ; row_hash TEXT;
BEGIN
 IF csrf IS NULL OR request_value IS NULL THEN RAISE EXCEPTION 'Assignment transaction authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,TRUE,FALSE);
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','action','assignmentId','expected','grant','reason','authorityBinding','review'])
   AND octet_length(body::TEXT)<=131072 AND public.canonical_enterprise_role_v1_keys(body->'review',ARRAY['contract','digest','confirmed'])
   AND body#>>'{review,contract}'='northstar.enterprise.assignment-review.v1' AND body#>'{review,confirmed}'='true'::JSONB
   AND jsonb_typeof(body#>'{review,digest}')='string' AND (body#>>'{review,digest}')~'^[0-9a-f]{64}$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Explicit assignment review required' USING ERRCODE='22023'; END IF;
 PERFORM public.canonical_enterprise_assignment_v1_fence(org);
 authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,TRUE,TRUE);
 request_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND request_key=request_value;
 IF prior.id IS NOT NULL THEN
  IF prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value THEN RAISE EXCEPTION 'Assignment key already used' USING ERRCODE='40001'; END IF;
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_assignment_v1_projection(prior),'authorization','not_evaluated');
 END IF;
 core:=body-'review';plan:=public.canonical_enterprise_assignment_v1_plan(org,authority,core);content:=plan->'grant';
 IF body#>>'{review,digest}' IS DISTINCT FROM plan->>'reviewDigest' THEN RAISE EXCEPTION 'Assignment review changed' USING ERRCODE='40001'; END IF;
 SELECT COALESCE(max(organization_revision),0) INTO ordinal_value FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org;
 IF ordinal_value=2147483647 THEN RAISE EXCEPTION 'Company assignment history bound reached' USING ERRCODE='54000'; END IF;
 ordinal_value:=ordinal_value+1;moment:=clock_timestamp();new_id:=gen_random_uuid();
 row_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'id',new_id,'organizationRevision',ordinal_value,
  'plan',plan,'requestDigest',request_hash,'actorUserId',actor,'sessionId',session_value,'recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
 INSERT INTO public.canonical_enterprise_assignment_revisions_v1(organization_id,assignment_id,revision,organization_revision,id,previous_id,previous_digest,action,state,
  recipient_user_id,recipient_membership_id,role_id,role_revision_id,role_revision,role_digest,expires_at,grant_document,grant_basis,reason,
  request_key,request_digest,request_document,review_digest,authority_binding,actor_user_id,actor_session_id,recorded_at,digest)
 VALUES(org,(plan->>'assignmentId')::UUID,(plan#>>'{previous,revision}')::INTEGER+1,ordinal_value,new_id,(plan#>>'{previous,id}')::UUID,plan#>>'{previous,digest}',
  plan->>'action',CASE WHEN plan->>'action'='grant' THEN 'granted' ELSE 'revoked' END,(content->>'actorUserId')::UUID,(content->>'membershipId')::UUID,
  (content->>'roleId')::UUID,(content#>>'{rolePin,id}')::UUID,(content#>>'{rolePin,revision}')::INTEGER,content#>>'{rolePin,digest}',
  (content->>'expiresAt')::TIMESTAMPTZ,content,plan->'grantBasis',core->>'reason',request_value,request_hash,body,plan->>'reviewDigest',authority->>'binding',actor,session_value,moment,row_hash)
 RETURNING * INTO stored;
 PERFORM public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,TRUE,TRUE);
 IF stored.action='grant' AND stored.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Assignment expired during commit' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_assignment_v1_projection(stored),'authorization','not_evaluated');
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_subject(org UUID,actor UUID,membership_value UUID,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE a RECORD;
BEGIN
 IF locked THEN
  PERFORM 1 FROM public.users WHERE id=actor AND organization_id=org FOR SHARE;
  PERFORM 1 FROM public.organization_memberships WHERE id=membership_value AND user_id=actor AND organization_id=org FOR SHARE;
 END IF;
 SELECT u.id,u.status AS user_status,u.updated_at AS user_updated,m.id AS membership_id,m.role,m.status,m.revoked_at,m.updated_at
 INTO a FROM public.users u JOIN public.organization_memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id
 WHERE u.id=actor AND u.organization_id=org AND m.id=membership_value;
 IF NOT FOUND OR (a.user_status='active' AND a.status='active' AND a.revoked_at IS NULL AND a.role IN('owner','admin','member','viewer')) IS NOT TRUE THEN
  RAISE EXCEPTION 'Current assignment membership unavailable' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('actorUserId',actor,'membershipId',membership_value,'role',a.role,
  'actorVersion',to_char(a.user_updated AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'membershipVersion',to_char(a.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_authority(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,manage BOOLEAN,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE a RECORD; subject JSONB; moment TIMESTAMPTZ; basis JSONB;
BEGIN
 IF org IS NULL OR actor IS NULL OR role_value IS NULL OR session_value IS NULL OR manage IS NULL OR locked IS NULL THEN
  RAISE EXCEPTION 'Current assignment authority unavailable' USING ERRCODE='42501'; END IF;
 SELECT s.membership_id,s.status,s.revoked_at,s.created_at,s.access_expires_at,s.refresh_expires_at,s.csrf_token_hash INTO a
 FROM public.auth_sessions s WHERE s.id=session_value AND s.user_id=actor AND s.organization_id=org;
 IF NOT FOUND THEN RAISE EXCEPTION 'Current assignment authority unavailable' USING ERRCODE='42501'; END IF;
 subject:=public.canonical_enterprise_assignment_v1_subject(org,actor,a.membership_id,locked);
 IF locked THEN PERFORM 1 FROM public.auth_sessions WHERE id=session_value AND user_id=actor AND organization_id=org FOR SHARE; END IF;
 moment:=clock_timestamp();
 IF (a.status='active' AND a.revoked_at IS NULL AND a.access_expires_at>moment AND a.refresh_expires_at>moment
   AND subject->>'role'=role_value AND (NOT manage OR role_value='owner')) IS NOT TRUE THEN
  RAISE EXCEPTION 'Current assignment authority unavailable' USING ERRCODE='42501'; END IF;
 IF (manage OR csrf IS NOT NULL) AND (length(csrf) BETWEEN 32 AND 512
   AND encode(sha256(convert_to(csrf,'UTF8')),'hex')=rtrim(a.csrf_token_hash)) IS NOT TRUE THEN
  RAISE EXCEPTION 'Current assignment CSRF unavailable' USING ERRCODE='42501'; END IF;
 basis:=jsonb_build_array('northstar.enterprise.assignment-authority.v1',org,subject,session_value,
  to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  to_char(a.access_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  to_char(a.refresh_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),rtrim(a.csrf_token_hash));
 PERFORM set_config('northstar.enterprise_assignment_company_id',org::TEXT,TRUE);
 PERFORM set_config('northstar.enterprise_role_company_id',org::TEXT,TRUE);
 PERFORM set_config('northstar.enterprise_company_id',org::TEXT,TRUE);
 RETURN jsonb_build_object('contract','northstar.enterprise.assignment-authority.v1','binding',public.canonical_enterprise_role_v1_digest(basis),'subject',subject);
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_role(org UUID,role_value UUID,pin JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE head public.canonical_enterprise_role_revisions_v1%ROWTYPE;
BEGIN
 SELECT * INTO head FROM public.canonical_enterprise_role_revisions_v1 WHERE organization_id=org AND role_id=role_value ORDER BY revision DESC LIMIT 1;
 IF head.id IS NULL OR head.state<>'active' OR pin IS DISTINCT FROM jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest) THEN
  RAISE EXCEPTION 'Current assigned role revision unavailable' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('roleId',head.role_id,'pin',pin,'definition',head.definition);
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_locations(org UUID,scope JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE item JSONB; head public.canonical_enterprise_location_revisions_v1%ROWTYPE; result JSONB:='[]'::JSONB;
BEGIN
 IF scope->>'kind'='company' THEN RETURN result; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(scope->'locationIds') LOOP
  SELECT * INTO head FROM public.canonical_enterprise_location_revisions_v1 WHERE organization_id=org AND location_id=(item#>>'{}')::UUID ORDER BY revision DESC LIMIT 1;
  IF head.id IS NULL OR head.state='transferred' THEN RAISE EXCEPTION 'Current assigned location unavailable' USING ERRCODE='42501'; END IF;
  result:=result||jsonb_build_array(jsonb_build_object('locationId',head.location_id,'pin',jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest),'state',head.state));
 END LOOP;
 RETURN result;
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_resolve(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB,locked BOOLEAN,check_locations BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; head public.canonical_enterprise_assignment_revisions_v1%ROWTYPE; role_head JSONB; grantor JSONB;
 requirement JSONB; ordinal BIGINT; request JSONB; identity JSONB;
BEGIN
 IF locked IS NULL OR check_locations IS NULL THEN RAISE EXCEPTION 'Scoped resolution flags invalid' USING ERRCODE='22023'; END IF;
 IF csrf IS NULL THEN RAISE EXCEPTION 'Scoped use CSRF unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,FALSE,locked);
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','assignmentId','expected','authorityBinding','scope','operation','request'])
   AND octet_length(body::TEXT)<=131072 AND body->>'contract'='northstar.enterprise.assignment-use.v1'
   AND jsonb_typeof(body->'assignmentId')='string' AND public.canonical_enterprise_role_v1_uuid(body->>'assignmentId')
   AND public.canonical_enterprise_role_v1_pin(body->'expected',FALSE) AND public.canonical_enterprise_assignment_v1_scope(body->'scope')
   AND public.canonical_enterprise_role_v1_keys(body->'operation',ARRAY['method','path','action'])
   AND jsonb_typeof(body->'authorityBinding')='string' AND (body->>'authorityBinding')~'^[0-9a-f]{64}$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Scoped use request invalid' USING ERRCODE='22023'; END IF;
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Scoped use session binding changed' USING ERRCODE='40001'; END IF;
 SELECT * INTO head FROM public.canonical_enterprise_assignment_revisions_v1 WHERE organization_id=org AND assignment_id=(body->>'assignmentId')::UUID ORDER BY revision DESC LIMIT 1;
 IF head.id IS NULL OR head.recipient_user_id<>actor OR head.recipient_membership_id<>(authority#>>'{subject,membershipId}')::UUID THEN
  RAISE EXCEPTION 'Current scoped assignment unavailable' USING ERRCODE='42501'; END IF;
 IF body->'expected' IS DISTINCT FROM jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest) THEN RAISE EXCEPTION 'Scoped assignment changed' USING ERRCODE='40001'; END IF;
 IF head.state<>'granted' OR head.expires_at<=clock_timestamp() OR authority->'subject' IS DISTINCT FROM head.grant_basis->'recipient' THEN
  RAISE EXCEPTION 'Current scoped assignment unavailable' USING ERRCODE='42501'; END IF;
 grantor:=public.canonical_enterprise_assignment_v1_subject(org,(head.grant_basis#>>'{grantor,actorUserId}')::UUID,(head.grant_basis#>>'{grantor,membershipId}')::UUID,locked);
 IF grantor->>'role'<>'owner' OR grantor IS DISTINCT FROM head.grant_basis->'grantor' THEN RAISE EXCEPTION 'Current granting authority unavailable' USING ERRCODE='42501'; END IF;
 role_head:=public.canonical_enterprise_assignment_v1_role(org,head.role_id,head.grant_document->'rolePin');
 IF body->'scope' IS DISTINCT FROM head.grant_document->'scope' THEN RAISE EXCEPTION 'Scoped assignment scope changed' USING ERRCODE='42501'; END IF;
 SELECT value,n INTO requirement,ordinal FROM jsonb_array_elements(public.canonical_enterprise_role_v1_catalogue()) WITH ORDINALITY t(value,n) WHERE value->'operation'=body->'operation';
 IF ordinal IS NULL OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(head.grant_document->'requirements')t(value) WHERE value=requirement)
   OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(role_head#>'{definition,requirements}')t(value) WHERE value=requirement)
   OR (ordinal>3 AND role_value NOT IN('owner','admin')) THEN RAISE EXCEPTION 'Current assigned operation unavailable' USING ERRCODE='42501'; END IF;
 request:=body->'request';
 IF ordinal IN(1,4) AND request<>'null'::JSONB THEN RAISE EXCEPTION 'Scoped read request invalid' USING ERRCODE='22023'; END IF;
 IF ordinal IN(2,3) AND (public.canonical_enterprise_role_v1_keys(request,ARRAY['contract','binding','location'])
   AND request->>'contract'=CASE WHEN ordinal=2 THEN 'northstar.enterprise.context.v1' ELSE 'northstar.enterprise.canonical-location-context.v1' END
   AND jsonb_typeof(request->'binding')='string' AND (request->>'binding')~'^[0-9a-f]{64}$' AND jsonb_typeof(request->'location')='object') IS NOT TRUE THEN
  RAISE EXCEPTION 'Scoped context request invalid' USING ERRCODE='22023'; END IF;
 IF ordinal=5 AND (public.canonical_enterprise_role_v1_keys(request,ARRAY['locationId','beforeRevision'])
   AND jsonb_typeof(request->'locationId')='string' AND public.canonical_enterprise_role_v1_uuid(request->>'locationId')
   AND (request->'beforeRevision'='null'::JSONB OR (jsonb_typeof(request->'beforeRevision')='number' AND (request->>'beforeRevision')~'^[1-9][0-9]{0,9}$'
     AND (request->>'beforeRevision')::NUMERIC<=2147483647))) IS NOT TRUE THEN RAISE EXCEPTION 'Scoped history request invalid' USING ERRCODE='22023'; END IF;
 IF ordinal>5 AND (jsonb_typeof(request)='object' AND request->'action'=body#>'{operation,action}' AND jsonb_typeof(request->'locationId')='string'
   AND public.canonical_enterprise_role_v1_uuid(request->>'locationId')) IS NOT TRUE THEN RAISE EXCEPTION 'Scoped transition request invalid' USING ERRCODE='22023'; END IF;
 IF body#>>'{scope,kind}'='locations' THEN
  IF ordinal<>5 AND ordinal<8 THEN RAISE EXCEPTION 'Company projection exceeds location grant' USING ERRCODE='42501'; END IF;
  IF NOT (body#>'{scope,locationIds}') @> jsonb_build_array(request->'locationId') THEN RAISE EXCEPTION 'Location exceeds grant' USING ERRCODE='42501'; END IF;
  IF body#>>'{operation,action}'='transfer' AND NOT (body#>'{scope,locationIds}') @> jsonb_build_array(request#>'{change,target,locationId}') THEN
   RAISE EXCEPTION 'Transfer target exceeds grant' USING ERRCODE='42501'; END IF;
  IF check_locations THEN PERFORM public.canonical_enterprise_assignment_v1_locations(org,body->'scope'); END IF;
 END IF;
 identity:=jsonb_build_object('assignmentId',head.assignment_id,'assignmentPin',body->'expected','roleId',head.role_id,'rolePin',head.grant_document->'rolePin',
  'actorUserId',actor,'membershipId',head.recipient_membership_id,'fixedRole',role_value,'scope',body->'scope','operation',body->'operation',
  'observedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'notReusable',TRUE);
 RETURN jsonb_build_object('operationIndex',ordinal,'authorization',identity);
END $$;

CREATE FUNCTION public.canonical_enterprise_assignment_v1_use(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,request_value UUID,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE resolution JSONB; ordinal INTEGER; committing BOOLEAN; prior public.canonical_enterprise_assignment_uses_v1%ROWTYPE;
 request_hash TEXT; result JSONB; data JSONB; new_id UUID; moment TIMESTAMPTZ; row_hash TEXT;
BEGIN
 SELECT n INTO ordinal FROM jsonb_array_elements(public.canonical_enterprise_role_v1_catalogue()) WITH ORDINALITY t(value,n) WHERE value->'operation'=body->'operation';
 IF ordinal IS NULL THEN RAISE EXCEPTION 'Scoped operation invalid' USING ERRCODE='22023'; END IF;
 committing:=ordinal>5 AND body#>>'{operation,path}'='/api/enterprise/locations/commit';
 IF (committing AND request_value IS NULL) OR (NOT committing AND request_value IS NOT NULL) THEN RAISE EXCEPTION 'Scoped request key invalid' USING ERRCODE='22023'; END IF;
 resolution:=public.canonical_enterprise_assignment_v1_resolve(org,actor,role_value,session_value,csrf,body,FALSE,TRUE);
 IF committing THEN
  PERFORM public.canonical_enterprise_assignment_v1_fence(org);
  resolution:=public.canonical_enterprise_assignment_v1_resolve(org,actor,role_value,session_value,csrf,body,TRUE,TRUE);
 END IF;
 request_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 IF committing THEN
  SELECT * INTO prior FROM public.canonical_enterprise_assignment_uses_v1 WHERE organization_id=org AND request_key=request_value;
  IF prior.id IS NOT NULL THEN
   IF prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value THEN RAISE EXCEPTION 'Scoped request key already used' USING ERRCODE='40001'; END IF;
   RETURN jsonb_set(prior.result,'{data,replayed}','true'::JSONB)||jsonb_build_object('authorization',resolution->'authorization','replayed',TRUE);
  END IF;
  IF EXISTS(SELECT 1 FROM public.canonical_enterprise_location_revisions_v1 WHERE organization_id=org AND request_key=request_value) THEN
   RAISE EXCEPTION 'Scoped key cannot adopt an existing location receipt' USING ERRCODE='40001'; END IF;
 END IF;
 IF ordinal<=3 THEN
  -- The repository must run the accepted JS context engine on THIS transaction
  -- and re-resolve before return. This SQL result alone executes no context read.
  RETURN jsonb_build_object('contract','northstar.enterprise.assignment-use-result.v1','authorization',resolution->'authorization','data',NULL,'operationExecuted',FALSE);
 ELSIF ordinal=4 THEN
  data:=public.canonical_enterprise_location_v1_read(org,actor,role_value,session_value,NULL,'catalogue',NULL);
 ELSIF ordinal=5 THEN
  data:=public.canonical_enterprise_location_v1_read(org,actor,role_value,session_value,(body#>>'{request,locationId}')::UUID,'history',(body#>>'{request,beforeRevision}')::INTEGER);
 ELSIF committing THEN
  data:=public.canonical_enterprise_location_v1_commit(org,actor,role_value,session_value,csrf,request_value,body->'request');
 ELSE
  data:=public.canonical_enterprise_location_v1_preview(org,actor,role_value,session_value,csrf,body->'request');
 END IF;
 -- Legitimate transfer may terminally change its source. Do not undo that
 -- accepted effect merely because the NEXT scoped request must now deny.
 resolution:=public.canonical_enterprise_assignment_v1_resolve(org,actor,role_value,session_value,csrf,body,committing,NOT committing);
 result:=jsonb_build_object('contract','northstar.enterprise.assignment-use-result.v1','authorization',resolution->'authorization','data',data,'operationExecuted',TRUE,'replayed',FALSE);
 IF committing THEN
  new_id:=gen_random_uuid();moment:=clock_timestamp();
  row_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'id',new_id,'requestDigest',request_hash,
   'assignmentId',body->'assignmentId','assignmentPin',body->'expected','locationReceipt',data#>'{receipt,pin}',
   'actorUserId',actor,'sessionId',session_value,'recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
  result:=result||jsonb_build_object('useReceipt',jsonb_build_object('id',new_id,'digest',row_hash));
  INSERT INTO public.canonical_enterprise_assignment_uses_v1(organization_id,request_key,id,assignment_id,assignment_revision_id,assignment_revision,assignment_digest,
   actor_user_id,actor_session_id,request_digest,request_document,location_revision_id,result,recorded_at,digest)
  VALUES(org,request_value,new_id,(body->>'assignmentId')::UUID,(body#>>'{expected,id}')::UUID,(body#>>'{expected,revision}')::INTEGER,body#>>'{expected,digest}',
   actor,session_value,request_hash,body,(data#>>'{receipt,pin,id}')::UUID,result,moment,row_hash);
 END IF;
 RETURN result;
END $$;

REVOKE ALL ON TABLE public.canonical_enterprise_assignment_fences_v1,public.canonical_enterprise_assignment_revisions_v1,public.canonical_enterprise_assignment_uses_v1 FROM PUBLIC;
DO $revoke$
DECLARE f RECORD; runtime_role TEXT:=current_setting('northstar.runtime_role',TRUE); table_name TEXT;
BEGIN
 FOR f IN SELECT oid::regprocedure AS identity FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'canonical_enterprise_assignment_v1_%' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',f.identity);
  IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.identity,runtime_role); END IF;
 END LOOP;
 IF runtime_role IS NOT NULL AND runtime_role<>'' THEN
  FOREACH table_name IN ARRAY ARRAY['canonical_enterprise_assignment_fences_v1','canonical_enterprise_assignment_revisions_v1','canonical_enterprise_assignment_uses_v1'] LOOP
   EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I',table_name,runtime_role);
  END LOOP;
 END IF;
END $revoke$;
