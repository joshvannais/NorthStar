-- Mission29 Part2B. Immutable company-scoped role definitions only.
-- No membership assignment, effective-role grant, entitlement, adoption or backfill.
-- Core organization permission administration has no premium subscription gate.

CREATE FUNCTION public.canonical_enterprise_role_v1_keys(v JSONB, fields TEXT[])
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN jsonb_typeof(v)='object' THEN
   COALESCE((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v) AS t(k)),ARRAY[]::TEXT[])=
   COALESCE((SELECT array_agg(k ORDER BY k) FROM unnest(fields) AS t(k)),ARRAY[]::TEXT[])
 ELSE FALSE END
$$;

CREATE FUNCTION public.canonical_enterprise_role_v1_uuid(v TEXT)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT COALESCE(length(v)=36 AND v~'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',FALSE)
$$;

CREATE FUNCTION public.canonical_enterprise_role_v1_text(v JSONB, maximum INTEGER, nullable BOOLEAN)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN v='null'::JSONB THEN nullable ELSE
   COALESCE(jsonb_typeof(v)='string' AND length(v#>>'{}') BETWEEN 1 AND maximum
     AND octet_length(v#>>'{}')<=maximum*4 AND btrim(v#>>'{}')=v#>>'{}'
     AND (v#>>'{}')!~'[[:cntrl:]]',FALSE) END
$$;

CREATE FUNCTION public.canonical_enterprise_role_v1_pin(v JSONB, empty_allowed BOOLEAN)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.canonical_enterprise_role_v1_keys(v,ARRAY['id','revision','digest']) IS NOT TRUE THEN RETURN FALSE; END IF;
 IF v->'revision'='0'::JSONB AND v->'id'='null'::JSONB AND v->'digest'='null'::JSONB THEN RETURN empty_allowed; END IF;
 RETURN COALESCE(jsonb_typeof(v->'id')='string' AND public.canonical_enterprise_role_v1_uuid(v->>'id')
   AND jsonb_typeof(v->'revision')='number' AND (v->>'revision')~'^[1-9][0-9]{0,9}$'
   AND (v->>'revision')::NUMERIC<=2147483647 AND jsonb_typeof(v->'digest')='string'
   AND length(v->>'digest')=64 AND (v->>'digest')~'^[0-9a-f]{64}$',FALSE);
END $$;

CREATE FUNCTION public.canonical_enterprise_role_v1_digest(v JSONB)
RETURNS TEXT LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT encode(sha256(convert_to('northstar.enterprise.custom-role-lifecycle.v1:'||v::TEXT,'UTF8')),'hex')
$$;


CREATE FUNCTION public.canonical_enterprise_role_v1_catalogue()
RETURNS JSONB LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT '[{"operation":{"method":"GET","path":"/api/enterprise/context","action":null},"capability":{"resource":"settings","action":"read"},"scope":"company_context"},{"operation":{"method":"POST","path":"/api/enterprise/context/resolve","action":null},"capability":{"resource":"settings","action":"read"},"scope":"legacy_profile_office"},{"operation":{"method":"POST","path":"/api/enterprise/context/resolve-canonical","action":null},"capability":{"resource":"settings","action":"read"},"scope":"canonical_active_location"},{"operation":{"method":"GET","path":"/api/enterprise/locations","action":null},"capability":{"resource":"settings","action":"read"},"scope":"company_location_catalogue"},{"operation":{"method":"GET","path":"/api/enterprise/locations/:locationId/history","action":null},"capability":{"resource":"settings","action":"read"},"scope":"company_location_history"},{"operation":{"method":"POST","path":"/api/enterprise/locations/preview","action":"create"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_creation"},{"operation":{"method":"POST","path":"/api/enterprise/locations/commit","action":"create"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_creation"},{"operation":{"method":"POST","path":"/api/enterprise/locations/preview","action":"activate"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_transition"},{"operation":{"method":"POST","path":"/api/enterprise/locations/commit","action":"activate"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_transition"},{"operation":{"method":"POST","path":"/api/enterprise/locations/preview","action":"deactivate"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_transition"},{"operation":{"method":"POST","path":"/api/enterprise/locations/commit","action":"deactivate"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_transition"},{"operation":{"method":"POST","path":"/api/enterprise/locations/preview","action":"rename"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_transition"},{"operation":{"method":"POST","path":"/api/enterprise/locations/commit","action":"rename"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_transition"},{"operation":{"method":"POST","path":"/api/enterprise/locations/preview","action":"correct"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_correction"},{"operation":{"method":"POST","path":"/api/enterprise/locations/commit","action":"correct"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_correction"},{"operation":{"method":"POST","path":"/api/enterprise/locations/preview","action":"relocate"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_relocation"},{"operation":{"method":"POST","path":"/api/enterprise/locations/commit","action":"relocate"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_relocation"},{"operation":{"method":"POST","path":"/api/enterprise/locations/preview","action":"transfer"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_succession"},{"operation":{"method":"POST","path":"/api/enterprise/locations/commit","action":"transfer"},"capability":{"resource":"settings","action":"update"},"scope":"company_location_succession"}]'::JSONB
$$;

CREATE FUNCTION public.canonical_enterprise_role_v1_definition(v JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE row_value JSONB; position_value BIGINT; previous_position BIGINT:=0;
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(v,ARRAY['name','capabilityContract','requirements'])
   AND public.canonical_enterprise_role_v1_text(v->'name',160,FALSE)
   AND lower(btrim(normalize(v->>'name',NFKC))) NOT IN('owner','admin','member','viewer')
   AND (v->>'name')!~U&'^[\00A0\1680\2000-\200A\2028\2029\202F\205F\3000]|[\00A0\1680\2000-\200A\2028\2029\202F\205F\3000]$'
   AND (v->>'name')!~U&'[\0080-\009F\200B-\200F\202A-\202E\2060-\206F\FEFF]'
   AND v->>'capabilityContract'='northstar.enterprise.capability-contract.v1'
   AND jsonb_typeof(v->'requirements')='array') IS NOT TRUE THEN RETURN FALSE; END IF;
 IF jsonb_array_length(v->'requirements') NOT BETWEEN 1 AND 19 THEN RETURN FALSE; END IF;
 FOR row_value IN SELECT value FROM jsonb_array_elements(v->'requirements') LOOP
  SELECT ordinal INTO position_value FROM jsonb_array_elements(public.canonical_enterprise_role_v1_catalogue()) WITH ORDINALITY AS t(value,ordinal)
   WHERE value=row_value;
  IF NOT FOUND OR position_value<=previous_position THEN RETURN FALSE; END IF;
  previous_position:=position_value;
 END LOOP;
 RETURN TRUE;
END $$;

CREATE TABLE public.canonical_enterprise_role_revisions_v1 (
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 role_id UUID NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 definition_version INTEGER NOT NULL CHECK(definition_version>0 AND definition_version<=revision),
 organization_revision INTEGER NOT NULL CHECK(organization_revision>0),
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 previous_id UUID,
 previous_digest TEXT,
 action TEXT NOT NULL CHECK(action IN('create','revise','review','activate','revoke')),
 definition JSONB NOT NULL CHECK(public.canonical_enterprise_role_v1_definition(definition)),
 state TEXT NOT NULL CHECK(state IN('draft','reviewed','active','revoked')),
 reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 2000 AND btrim(reason)=reason AND reason!~'[[:cntrl:]]'),
 request_key UUID NOT NULL,
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest~'^[0-9a-f]{64}$'),
 request_document JSONB NOT NULL,
 review_digest TEXT NOT NULL CHECK(length(review_digest)=64 AND review_digest~'^[0-9a-f]{64}$'),
 authority_binding TEXT NOT NULL CHECK(length(authority_binding)=64 AND authority_binding~'^[0-9a-f]{64}$'),
 actor_user_id UUID NOT NULL,
 actor_session_id UUID NOT NULL,
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,role_id,revision),
 UNIQUE(organization_id,id),
 UNIQUE(organization_id,role_id,id),
 UNIQUE(organization_id,request_key),
 UNIQUE(organization_id,organization_revision),
 FOREIGN KEY(organization_id,role_id,previous_id)
   REFERENCES public.canonical_enterprise_role_revisions_v1(organization_id,role_id,id),
 CHECK((revision=1 AND definition_version=1 AND action='create' AND previous_id IS NULL AND previous_digest IS NULL AND state='draft')
   OR (revision>1 AND action<>'create' AND previous_id IS NOT NULL AND previous_digest IS NOT NULL AND length(previous_digest)=64 AND previous_digest~'^[0-9a-f]{64}$')),
 CHECK((action IN('create','revise') AND state='draft') OR (action='review' AND state='reviewed')
   OR (action='activate' AND state='active') OR (action='revoke' AND state='revoked'))
);

CREATE INDEX canonical_enterprise_role_revisions_v1_latest
 ON public.canonical_enterprise_role_revisions_v1(organization_id,role_id,revision DESC);

CREATE FUNCTION public.canonical_enterprise_role_v1_immutable()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Role definition history is immutable' USING ERRCODE='42501'; END $$;
CREATE TRIGGER canonical_enterprise_role_revisions_v1_immutable
 BEFORE UPDATE OR DELETE OR TRUNCATE ON public.canonical_enterprise_role_revisions_v1
 FOR EACH STATEMENT EXECUTE FUNCTION public.canonical_enterprise_role_v1_immutable();

ALTER TABLE public.canonical_enterprise_role_revisions_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.canonical_enterprise_role_revisions_v1 FORCE ROW LEVEL SECURITY;
CREATE POLICY canonical_enterprise_role_revisions_v1_tenant
 ON public.canonical_enterprise_role_revisions_v1
 USING(organization_id::TEXT=current_setting('northstar.enterprise_role_company_id',TRUE))
 WITH CHECK(organization_id::TEXT=current_setting('northstar.enterprise_role_company_id',TRUE));

CREATE FUNCTION public.canonical_enterprise_role_v1_authority(
 org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,mutation_required BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE a RECORD; moment TIMESTAMPTZ; basis JSONB; write_intent BOOLEAN:=mutation_required OR csrf IS NOT NULL;
BEGIN
 IF org IS NULL OR actor IS NULL OR role_value IS NULL OR session_value IS NULL OR mutation_required IS NULL THEN
  RAISE EXCEPTION 'Current role definition authority unavailable' USING ERRCODE='42501'; END IF;
 IF mutation_required THEN
  PERFORM 1 FROM public.users WHERE id=actor AND organization_id=org FOR SHARE;
  PERFORM 1 FROM public.organization_memberships WHERE user_id=actor AND organization_id=org FOR SHARE;
  PERFORM 1 FROM public.auth_sessions WHERE id=session_value AND user_id=actor AND organization_id=org FOR SHARE;
 END IF;
 SELECT u.id,u.organization_id,u.status AS user_status,u.updated_at AS actor_updated,
   m.id AS membership_id,m.role,m.status AS membership_status,m.revoked_at AS membership_revoked,m.updated_at AS membership_updated,
   s.id AS session_id,s.status AS session_status,s.revoked_at AS session_revoked,s.created_at AS session_created,
   s.access_expires_at,s.refresh_expires_at,s.csrf_token_hash
 INTO a
 FROM public.auth_sessions s
 JOIN public.users u ON u.id=s.user_id AND u.organization_id=s.organization_id
 JOIN public.organization_memberships m ON m.id=s.membership_id AND m.organization_id=s.organization_id AND m.user_id=u.id
 JOIN public.organizations company ON company.id=s.organization_id
 WHERE s.id=session_value AND s.user_id=actor AND s.organization_id=org;
 moment:=clock_timestamp();
 IF NOT FOUND OR (a.user_status='active' AND a.membership_status='active' AND a.membership_revoked IS NULL
   AND a.session_status='active' AND a.session_revoked IS NULL AND a.access_expires_at>moment AND a.refresh_expires_at>moment
   AND a.role=role_value AND role_value IN('owner','admin')) IS NOT TRUE THEN
  RAISE EXCEPTION 'Current role definition authority unavailable' USING ERRCODE='42501'; END IF;
 IF write_intent AND (role_value='owner' AND length(csrf) BETWEEN 32 AND 512
   AND encode(sha256(convert_to(csrf,'UTF8')),'hex')=rtrim(a.csrf_token_hash)) IS NOT TRUE THEN
  RAISE EXCEPTION 'Current role definition write authority unavailable' USING ERRCODE='42501'; END IF;
 basis:=jsonb_build_array('northstar.enterprise.custom-role-authority.v1',org,actor,role_value,session_value,a.membership_id,
   to_char(a.actor_updated AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
   to_char(a.membership_updated AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
   to_char(a.session_created AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
   to_char(a.access_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
   to_char(a.refresh_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),rtrim(a.csrf_token_hash),
   public.canonical_enterprise_role_v1_digest(public.canonical_enterprise_role_v1_catalogue()));
 PERFORM set_config('northstar.enterprise_role_company_id',org::TEXT,TRUE);
 RETURN jsonb_build_object('contract','northstar.enterprise.custom-role-authority.v1','binding',public.canonical_enterprise_role_v1_digest(basis));
END $$;

CREATE FUNCTION public.canonical_enterprise_role_v1_projection(r public.canonical_enterprise_role_revisions_v1)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('roleId',r.role_id,'pin',jsonb_build_object('id',r.id,'revision',r.revision,'digest',r.digest),
  'definitionVersion',r.definition_version,'definition',r.definition,'state',r.state,'action',r.action,
  'reason',r.reason,'previous',jsonb_build_object('id',r.previous_id,'digest',r.previous_digest),
  'actorUserId',r.actor_user_id,'actorSessionId',r.actor_session_id,
  'recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'grantsAccess',FALSE)
$$;

CREATE FUNCTION public.canonical_enterprise_role_v1_plan(org UUID,authority JSONB,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE head public.canonical_enterprise_role_revisions_v1%ROWTYPE; action_value TEXT; definition_value JSONB;
 role_value UUID; next_state TEXT; next_version INTEGER; previous_value JSONB; basis JSONB;
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','action','roleId','expected','definition','reason','authorityBinding'])
   AND octet_length(body::TEXT)<=65536 AND body->>'contract'='northstar.enterprise.custom-role-lifecycle.v1'
   AND body->>'action' IN('create','revise','review','activate','revoke')
   AND jsonb_typeof(body->'roleId')='string' AND public.canonical_enterprise_role_v1_uuid(body->>'roleId')
   AND public.canonical_enterprise_role_v1_pin(body->'expected',body->>'action'='create')
   AND public.canonical_enterprise_role_v1_text(body->'reason',2000,FALSE)
   AND (body->>'reason')!~U&'[\0080-\009F\200B-\200F\202A-\202E\2060-\206F\FEFF]'
   AND jsonb_typeof(body->'authorityBinding')='string' AND length(body->>'authorityBinding')=64
   AND (body->>'authorityBinding')~'^[0-9a-f]{64}$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Role definition request invalid' USING ERRCODE='22023'; END IF;
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN
  RAISE EXCEPTION 'Role definition authority changed' USING ERRCODE='40001'; END IF;
 action_value:=body->>'action';role_value:=(body->>'roleId')::UUID;
 SELECT * INTO head FROM public.canonical_enterprise_role_revisions_v1
  WHERE organization_id=org AND role_id=role_value ORDER BY revision DESC LIMIT 1;
 previous_value:=CASE WHEN head.id IS NULL THEN jsonb_build_object('id',NULL,'revision',0,'digest',NULL)
  ELSE jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest) END;
 IF body->'expected' IS DISTINCT FROM previous_value THEN
  RAISE EXCEPTION 'Role definition head changed' USING ERRCODE='40001'; END IF;
 IF head.id IS NULL AND action_value<>'create' THEN RAISE EXCEPTION 'Role definition unavailable' USING ERRCODE='P0002'; END IF;
 IF head.id IS NOT NULL AND action_value='create' THEN RAISE EXCEPTION 'Role definition identity already exists' USING ERRCODE='40001'; END IF;
 IF head.state='revoked' THEN RAISE EXCEPTION 'Revoked role definition is terminal' USING ERRCODE='22023'; END IF;
 IF head.revision=2147483647 OR (action_value='revise' AND head.definition_version=2147483647) THEN
  RAISE EXCEPTION 'Role definition history bound reached' USING ERRCODE='54000'; END IF;
 IF action_value IN('create','revise') THEN
  IF public.canonical_enterprise_role_v1_definition(body->'definition') IS NOT TRUE THEN
   RAISE EXCEPTION 'Role definition requirements invalid' USING ERRCODE='22023'; END IF;
  definition_value:=body->'definition'; next_state:='draft';next_version:=COALESCE(head.definition_version,0)+1;
 ELSE
  IF body->'definition' IS DISTINCT FROM 'null'::JSONB THEN RAISE EXCEPTION 'Role definition change invalid' USING ERRCODE='22023'; END IF;
  definition_value:=head.definition;next_version:=head.definition_version;
  IF action_value='review' AND head.state='draft' THEN next_state:='reviewed';
  ELSIF action_value='activate' AND head.state='reviewed' THEN next_state:='active';
  ELSIF action_value='revoke' THEN next_state:='revoked';
  ELSE RAISE EXCEPTION 'Role definition transition unavailable' USING ERRCODE='22023'; END IF;
 END IF;
 -- Revalidate every inherited exact reference during every transition, including
 -- activation/revocation. A historical reviewed/active state is not a grant.
 IF public.canonical_enterprise_role_v1_definition(definition_value) IS NOT TRUE THEN
  RAISE EXCEPTION 'Current role definition requirements unavailable' USING ERRCODE='42501'; END IF;
 basis:=jsonb_build_object('contract','northstar.enterprise.custom-role-review.v1','organizationId',org,'roleId',role_value,
  'action',action_value,'previous',previous_value,'previousState',head.state,'nextState',next_state,
  'definitionVersion',next_version,'definition',definition_value,'reason',body->>'reason','authority',authority,
  'consequence',CASE WHEN action_value='revise' AND head.state='active' THEN 'Active definition becomes draft; no assignment or current access is changed.'
   ELSE 'Definition history only; no membership assignment or current access grant.' END);
 RETURN basis||jsonb_build_object('reviewDigest',public.canonical_enterprise_role_v1_digest(basis));
END $$;

CREATE FUNCTION public.canonical_enterprise_role_v1_read(
 org UUID,actor UUID,role_value TEXT,session_value UUID,role_value_id UUID,mode_value TEXT,before_revision INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; result JSONB; total BIGINT; next_value INTEGER;
BEGIN
 authority:=public.canonical_enterprise_role_v1_authority(org,actor,role_value,session_value,NULL,FALSE);
 IF mode_value IS NULL OR mode_value NOT IN('catalogue','history') THEN RAISE EXCEPTION 'Role definition read invalid' USING ERRCODE='22023'; END IF;
 IF mode_value='history' THEN
  IF role_value_id IS NULL OR (before_revision IS NOT NULL AND before_revision<=0) THEN RAISE EXCEPTION 'Role definition history scope invalid' USING ERRCODE='22023'; END IF;
  SELECT count(*) INTO total FROM public.canonical_enterprise_role_revisions_v1 WHERE organization_id=org AND role_id=role_value_id;
  IF total=0 THEN RAISE EXCEPTION 'Role definition unavailable' USING ERRCODE='P0002'; END IF;
  SELECT COALESCE(jsonb_agg(public.canonical_enterprise_role_v1_projection(r) ORDER BY r.revision DESC),'[]'::JSONB),min(r.revision)
   INTO result,next_value FROM(SELECT * FROM public.canonical_enterprise_role_revisions_v1 WHERE organization_id=org AND role_id=role_value_id
    AND (before_revision IS NULL OR revision<before_revision) ORDER BY revision DESC LIMIT 100)r;
  RETURN jsonb_build_object('authority',authority,'history',result,'total',total,'nextBeforeRevision',CASE WHEN next_value>1 THEN next_value ELSE NULL END,'grantsAccess',FALSE);
 END IF;
 IF role_value_id IS NOT NULL OR before_revision IS NOT NULL THEN RAISE EXCEPTION 'Role definition catalogue scope invalid' USING ERRCODE='22023'; END IF;
 WITH heads AS(SELECT DISTINCT ON(role_id) * FROM public.canonical_enterprise_role_revisions_v1 WHERE organization_id=org ORDER BY role_id,revision DESC)
 SELECT count(*) INTO total FROM heads;
 WITH heads AS(SELECT DISTINCT ON(role_id) * FROM public.canonical_enterprise_role_revisions_v1 WHERE organization_id=org ORDER BY role_id,revision DESC)
 SELECT COALESCE(jsonb_agg(public.canonical_enterprise_role_v1_projection(r) ORDER BY r.role_id),'[]'::JSONB)
  INTO result FROM(SELECT * FROM heads ORDER BY role_id LIMIT 1000)r;
 RETURN jsonb_build_object('contract','northstar.enterprise.custom-role-lifecycle.v1','authority',authority,'roles',result,'total',total,'truncated',total>1000,'grantsAccess',FALSE);
END $$;

CREATE FUNCTION public.canonical_enterprise_role_v1_preview(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; plan JSONB;
BEGIN
 IF csrf IS NULL THEN RAISE EXCEPTION 'Role definition review authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_role_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 plan:=public.canonical_enterprise_role_v1_plan(org,authority,body);
 RETURN jsonb_build_object('contract','northstar.enterprise.custom-role-review.v1','plan',plan,
  'review',jsonb_build_object('contract','northstar.enterprise.custom-role-review.v1','digest',plan->'reviewDigest','confirmed',FALSE),'grantsAccess',FALSE);
END $$;

CREATE FUNCTION public.canonical_enterprise_role_v1_commit(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,request_value UUID,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; prior public.canonical_enterprise_role_revisions_v1%ROWTYPE; stored public.canonical_enterprise_role_revisions_v1%ROWTYPE;
 core JSONB; plan JSONB; request_hash TEXT; next_revision INTEGER; ordinal_value INTEGER; moment TIMESTAMPTZ; new_id UUID; row_hash TEXT;
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' OR request_value IS NULL OR csrf IS NULL THEN
  RAISE EXCEPTION 'Role definition transaction authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_role_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','action','roleId','expected','definition','reason','authorityBinding','review'])
   AND octet_length(body::TEXT)<=65536 AND public.canonical_enterprise_role_v1_keys(body->'review',ARRAY['contract','digest','confirmed'])
   AND body#>'{review,contract}'=to_jsonb('northstar.enterprise.custom-role-review.v1'::TEXT)
   AND body#>'{review,confirmed}'='true'::JSONB AND jsonb_typeof(body#>'{review,digest}')='string'
   AND length(body#>>'{review,digest}')=64 AND (body#>>'{review,digest}')~'^[0-9a-f]{64}$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Explicit role definition review confirmation required' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('northstar.enterprise.custom-role:'||org::TEXT,0));
 PERFORM 1 FROM public.organizations WHERE id=org FOR UPDATE;
 authority:=public.canonical_enterprise_role_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
 request_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_role_revisions_v1 WHERE organization_id=org AND request_key=request_value;
 IF prior.id IS NOT NULL THEN
  IF prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value THEN
   RAISE EXCEPTION 'Role definition request key already used' USING ERRCODE='40001'; END IF;
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_role_v1_projection(prior),'grantsAccess',FALSE);
 END IF;
 core:=body-'review';plan:=public.canonical_enterprise_role_v1_plan(org,authority,core);
 IF body#>>'{review,digest}' IS DISTINCT FROM plan->>'reviewDigest' THEN RAISE EXCEPTION 'Role definition review changed' USING ERRCODE='40001'; END IF;
 SELECT COALESCE(max(organization_revision),0) INTO ordinal_value FROM public.canonical_enterprise_role_revisions_v1 WHERE organization_id=org;
 IF ordinal_value=2147483647 THEN RAISE EXCEPTION 'Company role definition history bound reached' USING ERRCODE='54000'; END IF;
 ordinal_value:=ordinal_value+1;next_revision:=(plan#>>'{previous,revision}')::INTEGER+1;moment:=clock_timestamp();new_id:=gen_random_uuid();
 row_hash:=public.canonical_enterprise_role_v1_digest(jsonb_build_object('organizationId',org,'id',new_id,'revision',next_revision,
  'organizationRevision',ordinal_value,'plan',plan,'requestDigest',request_hash,'actorUserId',actor,'sessionId',session_value,
  'recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
 INSERT INTO public.canonical_enterprise_role_revisions_v1(organization_id,role_id,revision,definition_version,organization_revision,id,
  previous_id,previous_digest,action,definition,state,reason,request_key,request_digest,request_document,review_digest,authority_binding,
  actor_user_id,actor_session_id,recorded_at,digest)
 VALUES(org,(plan->>'roleId')::UUID,next_revision,(plan->>'definitionVersion')::INTEGER,ordinal_value,new_id,
  (plan#>>'{previous,id}')::UUID,plan#>>'{previous,digest}',plan->>'action',plan->'definition',plan->>'nextState',core->>'reason',
  request_value,request_hash,body,plan->>'reviewDigest',authority->>'binding',actor,session_value,moment,row_hash) RETURNING * INTO stored;
 PERFORM public.canonical_enterprise_role_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_role_v1_projection(stored),'grantsAccess',FALSE);
END $$;

REVOKE ALL ON TABLE public.canonical_enterprise_role_revisions_v1 FROM PUBLIC;
DO $revoke$
DECLARE f RECORD; runtime_role TEXT:=current_setting('northstar.runtime_role',TRUE);
BEGIN
 FOR f IN SELECT oid::regprocedure AS identity FROM pg_proc WHERE pronamespace='public'::regnamespace
   AND proname LIKE 'canonical_enterprise_role_v1_%' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',f.identity);
  IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.identity,runtime_role); END IF;
 END LOOP;
 IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON TABLE public.canonical_enterprise_role_revisions_v1 FROM %I',runtime_role); END IF;
END $revoke$;
