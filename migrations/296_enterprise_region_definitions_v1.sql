-- Mission29 Part3A. Explicit company-local grouping only, never a scope grant.
-- No legacy office adoption, regional assignment, aggregation or record movement.

CREATE FUNCTION public.canonical_enterprise_region_v1_keys(v JSONB, fields TEXT[])
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN jsonb_typeof(v)='object' THEN
   COALESCE((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v) AS t(k)),ARRAY[]::TEXT[])=
   COALESCE((SELECT array_agg(k ORDER BY k) FROM unnest(fields) AS t(k)),ARRAY[]::TEXT[])
 ELSE FALSE END
$$;

CREATE FUNCTION public.canonical_enterprise_region_v1_uuid(v TEXT)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT COALESCE(length(v)=36 AND v~'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',FALSE)
$$;

CREATE FUNCTION public.canonical_enterprise_region_v1_text(v JSONB, maximum INTEGER, nullable BOOLEAN)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN v='null'::JSONB THEN nullable ELSE COALESCE(jsonb_typeof(v)='string'
  AND length(v#>>'{}') BETWEEN 1 AND maximum AND octet_length(v#>>'{}')<=maximum*4
  AND btrim(v#>>'{}')=v#>>'{}' AND (v#>>'{}')!~'[[:cntrl:]]'
  AND (v#>>'{}')!~U&'^[\00A0\1680\2000-\200A\2028\2029\202F\205F\3000]|[\00A0\1680\2000-\200A\2028\2029\202F\205F\3000]$'
  AND (v#>>'{}')!~U&'[\0080-\009F\200B-\200F\202A-\202E\2060-\206F\FEFF]',FALSE) END
$$;

CREATE FUNCTION public.canonical_enterprise_region_v1_pin(v JSONB, empty_allowed BOOLEAN)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.canonical_enterprise_region_v1_keys(v,ARRAY['id','revision','digest']) IS NOT TRUE THEN RETURN FALSE; END IF;
 IF v->'revision'='0'::JSONB AND v->'id'='null'::JSONB AND v->'digest'='null'::JSONB THEN RETURN empty_allowed; END IF;
 RETURN COALESCE(jsonb_typeof(v->'id')='string' AND public.canonical_enterprise_region_v1_uuid(v->>'id')
  AND jsonb_typeof(v->'revision')='number' AND (v->>'revision')~'^[1-9][0-9]{0,9}$'
  AND (v->>'revision')::NUMERIC<=2147483647 AND jsonb_typeof(v->'digest')='string'
  AND length(v->>'digest')=64 AND (v->>'digest')~'^[0-9a-f]{64}$',FALSE);
END $$;

CREATE FUNCTION public.canonical_enterprise_region_v1_profile(v JSONB)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT COALESCE(public.canonical_enterprise_region_v1_keys(v,ARRAY['id','version','hash'])
  AND jsonb_typeof(v->'id')='string' AND public.canonical_enterprise_region_v1_uuid(v->>'id')
  AND jsonb_typeof(v->'version')='string' AND length(v->>'version')<=100 AND (v->>'version')~'^org-profile-v[1-9][0-9]*$'
  AND jsonb_typeof(v->'hash')='string' AND length(v->>'hash')=64 AND (v->>'hash')~'^[0-9a-f]{64}$',FALSE)
$$;

CREATE FUNCTION public.canonical_enterprise_region_v1_digest(v JSONB)
RETURNS TEXT LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT encode(sha256(convert_to('northstar.enterprise.region-definitions.v1:'||v::TEXT,'UTF8')),'hex')
$$;

CREATE FUNCTION public.canonical_enterprise_region_v1_definition(v JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE item JSONB; previous_id TEXT;
BEGIN
 IF (public.canonical_enterprise_region_v1_keys(v,ARRAY['name','overlapRule','locations'])
  AND public.canonical_enterprise_region_v1_text(v->'name',160,FALSE)
  AND v->>'overlapRule'='allow_same_company' AND jsonb_typeof(v->'locations')='array') IS NOT TRUE THEN RETURN FALSE; END IF;
 IF jsonb_array_length(v->'locations')>128 THEN RETURN FALSE; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(v->'locations') LOOP
  IF (public.canonical_enterprise_region_v1_keys(item,ARRAY['locationId','pin'])
   AND jsonb_typeof(item->'locationId')='string' AND public.canonical_enterprise_region_v1_uuid(item->>'locationId')
   AND public.canonical_enterprise_region_v1_pin(item->'pin',FALSE)) IS NOT TRUE THEN RETURN FALSE; END IF;
  IF previous_id IS NOT NULL AND (item->>'locationId') COLLATE "C"<=previous_id COLLATE "C" THEN RETURN FALSE; END IF;
  previous_id:=item->>'locationId';
 END LOOP;
 RETURN TRUE;
END $$;

CREATE TABLE public.canonical_enterprise_region_revisions_v1 (
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 region_id UUID NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 definition_version INTEGER NOT NULL CHECK(definition_version>0 AND definition_version<=revision),
 organization_revision INTEGER NOT NULL CHECK(organization_revision>0),
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 previous_id UUID,
 previous_digest TEXT,
 action TEXT NOT NULL CHECK(action IN('create','revise','activate','deactivate','revoke')),
 definition JSONB NOT NULL CHECK(public.canonical_enterprise_region_v1_definition(definition)),
 state TEXT NOT NULL CHECK(state IN('inactive','active','revoked')),
 source_profile_pin JSONB NOT NULL CHECK(public.canonical_enterprise_region_v1_profile(source_profile_pin)),
 reason TEXT NOT NULL CHECK(public.canonical_enterprise_region_v1_text(to_jsonb(reason),2000,FALSE)),
 request_key UUID NOT NULL,
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest~'^[0-9a-f]{64}$'),
 request_document JSONB NOT NULL CHECK(jsonb_typeof(request_document)='object'),
 review_digest TEXT NOT NULL CHECK(length(review_digest)=64 AND review_digest~'^[0-9a-f]{64}$'),
 authority_binding TEXT NOT NULL CHECK(length(authority_binding)=64 AND authority_binding~'^[0-9a-f]{64}$'),
 actor_user_id UUID NOT NULL,
 actor_session_id UUID NOT NULL,
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,region_id,revision),
 UNIQUE(organization_id,id),
 UNIQUE(organization_id,region_id,id),
 UNIQUE(organization_id,request_key),
 UNIQUE(organization_id,organization_revision),
 FOREIGN KEY(organization_id,region_id,previous_id)
  REFERENCES public.canonical_enterprise_region_revisions_v1(organization_id,region_id,id),
 CHECK((revision=1 AND definition_version=1 AND action='create' AND previous_id IS NULL AND previous_digest IS NULL AND state='inactive')
  OR (revision>1 AND action<>'create' AND previous_id IS NOT NULL AND previous_digest IS NOT NULL AND length(previous_digest)=64 AND previous_digest~'^[0-9a-f]{64}$')),
 CHECK((action='create' AND state='inactive') OR (action='revise' AND state IN('inactive','active'))
  OR (action='activate' AND state='active') OR (action='deactivate' AND state='inactive') OR (action='revoke' AND state='revoked'))
);

CREATE FUNCTION public.canonical_enterprise_region_v1_immutable()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Region history is immutable' USING ERRCODE='42501'; END $$;
CREATE TRIGGER canonical_enterprise_region_v1_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON public.canonical_enterprise_region_revisions_v1
 FOR EACH STATEMENT EXECUTE FUNCTION public.canonical_enterprise_region_v1_immutable();
ALTER TABLE public.canonical_enterprise_region_revisions_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.canonical_enterprise_region_revisions_v1 FORCE ROW LEVEL SECURITY;
CREATE POLICY canonical_enterprise_region_revisions_v1_tenant ON public.canonical_enterprise_region_revisions_v1
 USING(organization_id::TEXT=current_setting('northstar.enterprise_region_company_id',TRUE))
 WITH CHECK(organization_id::TEXT=current_setting('northstar.enterprise_region_company_id',TRUE));

CREATE FUNCTION public.canonical_enterprise_region_v1_authority(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE identity_value JSONB; location_value JSONB;
BEGIN
 IF org IS NULL OR actor IS NULL OR role_value IS NULL OR session_value IS NULL OR locked IS NULL THEN
  RAISE EXCEPTION 'Current region authority unavailable' USING ERRCODE='42501'; END IF;
 IF locked THEN
  -- Normal login takes identity rows before company FK/material locks. Do not
  -- wait in the opposite order after the inherited company fence is held.
  BEGIN
   PERFORM 1 FROM public.users WHERE id=actor AND organization_id=org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.organization_memberships WHERE user_id=actor AND organization_id=org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.auth_sessions WHERE id=session_value AND user_id=actor AND organization_id=org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.canonical_business_profiles WHERE organization_id=org AND is_active=TRUE FOR SHARE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
   RAISE EXCEPTION 'Region authority changed while busy' USING ERRCODE='40001';
  END;
 END IF;
 -- BOTH authorities remain mandatory. Organization administration is never an
 -- implicit location grant; this is the existing current company location-read
 -- gate, not its premium operational mutation gate or an assignment resolver.
 identity_value:=public.canonical_enterprise_role_v1_authority(org,actor,role_value,session_value,csrf,locked);
 location_value:=public.canonical_enterprise_location_v1_authority(org,actor,role_value,session_value,NULL,FALSE);
 IF public.canonical_enterprise_region_v1_profile(location_value->'profilePin') IS NOT TRUE THEN
  RAISE EXCEPTION 'Current region location source unavailable' USING ERRCODE='55000'; END IF;
 PERFORM set_config('northstar.enterprise_region_company_id',org::TEXT,TRUE);
 RETURN jsonb_build_object('contract','northstar.enterprise.region-authority.v1','profilePin',location_value->'profilePin',
  'binding',public.canonical_enterprise_region_v1_digest(jsonb_build_array('northstar.enterprise.region-authority.v1',org,actor,role_value,session_value,
   identity_value->>'binding',location_value->>'binding')),'grantsAccess',FALSE);
END $$;

CREATE FUNCTION public.canonical_enterprise_region_v1_locations_current(org UUID,definition_value JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE valid BOOLEAN;
BEGIN
 IF public.canonical_enterprise_region_v1_definition(definition_value) IS NOT TRUE THEN RETURN FALSE; END IF;
 SELECT NOT EXISTS(
  SELECT 1 FROM jsonb_array_elements(definition_value->'locations') AS item(value)
  LEFT JOIN LATERAL(SELECT r.id,r.revision,r.digest,r.state FROM public.canonical_enterprise_location_revisions_v1 r
   WHERE r.organization_id=org AND r.location_id=(item.value->>'locationId')::UUID ORDER BY r.revision DESC LIMIT 1) head ON TRUE
  WHERE head.id IS NULL OR head.state<>'active' OR item.value->'pin' IS DISTINCT FROM
   jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest)) INTO valid;
 RETURN valid;
END $$;

CREATE FUNCTION public.canonical_enterprise_region_v1_projection(r public.canonical_enterprise_region_revisions_v1)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('reference',jsonb_build_object('kind','region_identity','organizationId',r.organization_id,'id',r.region_id),
  'regionId',r.region_id,'pin',jsonb_build_object('id',r.id,'revision',r.revision,'digest',r.digest),
  'definitionVersion',r.definition_version,'definition',r.definition,'declaredState',r.state,'action',r.action,
  'sourceProfilePin',r.source_profile_pin,'reason',r.reason,'previous',jsonb_build_object('id',r.previous_id,'digest',r.previous_digest),
  'actorUserId',r.actor_user_id,'recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'evaluation','historical_not_current','grantsAccess',FALSE,'operationalScopeChanged',FALSE)
$$;

CREATE FUNCTION public.canonical_enterprise_region_v1_current_projection(r public.canonical_enterprise_region_revisions_v1,authority JSONB)
RETURNS JSONB LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE source_current BOOLEAN;
BEGIN
 source_current:=r.source_profile_pin=authority->'profilePin' AND public.canonical_enterprise_region_v1_locations_current(r.organization_id,r.definition);
 RETURN public.canonical_enterprise_region_v1_projection(r)||jsonb_build_object('evaluation','current_snapshot','sourceCurrent',source_current,
  'effectiveState',CASE WHEN r.state='active' AND NOT source_current THEN 'unavailable' ELSE r.state END);
END $$;

CREATE FUNCTION public.canonical_enterprise_region_v1_plan(org UUID,authority JSONB,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE head public.canonical_enterprise_region_revisions_v1%ROWTYPE; region_value UUID; action_value TEXT;
 definition_value JSONB; source_value JSONB; previous_value JSONB; next_state TEXT; next_version INTEGER;
 organization_number INTEGER; basis JSONB;
BEGIN
 IF (public.canonical_enterprise_region_v1_keys(body,ARRAY['contract','action','regionId','expected','definition','reason','authorityBinding'])
  AND octet_length(body::TEXT)<=131072 AND body->>'contract'='northstar.enterprise.region-definitions.v1'
  AND body->>'action' IN('create','revise','activate','deactivate','revoke')
  AND jsonb_typeof(body->'regionId')='string' AND public.canonical_enterprise_region_v1_uuid(body->>'regionId')
  AND public.canonical_enterprise_region_v1_pin(body->'expected',body->>'action'='create')
  AND public.canonical_enterprise_region_v1_text(body->'reason',2000,FALSE)
  AND jsonb_typeof(body->'authorityBinding')='string' AND length(body->>'authorityBinding')=64
  AND (body->>'authorityBinding')~'^[0-9a-f]{64}$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Region request invalid' USING ERRCODE='22023'; END IF;
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Region authority changed' USING ERRCODE='40001'; END IF;
 region_value:=(body->>'regionId')::UUID;action_value:=body->>'action';
 SELECT * INTO head FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=org AND region_id=region_value ORDER BY revision DESC LIMIT 1;
 IF head.id IS NULL AND action_value<>'create' THEN RAISE EXCEPTION 'Region unavailable' USING ERRCODE='P0002'; END IF;
 previous_value:=CASE WHEN head.id IS NULL THEN jsonb_build_object('id',NULL,'revision',0,'digest',NULL)
  ELSE jsonb_build_object('id',head.id,'revision',head.revision,'digest',head.digest) END;
 IF body->'expected' IS DISTINCT FROM previous_value THEN RAISE EXCEPTION 'Region head changed' USING ERRCODE='40001'; END IF;
 IF head.id IS NOT NULL AND action_value='create' THEN RAISE EXCEPTION 'Region identity already exists' USING ERRCODE='40001'; END IF;
 IF head.state='revoked' THEN RAISE EXCEPTION 'Revoked region is terminal' USING ERRCODE='22023'; END IF;
 IF head.revision=2147483647 OR (action_value='revise' AND head.definition_version=2147483647) THEN
  RAISE EXCEPTION 'Region history bound reached' USING ERRCODE='54000'; END IF;
 IF action_value IN('create','revise') THEN
  IF public.canonical_enterprise_region_v1_definition(body->'definition') IS NOT TRUE THEN RAISE EXCEPTION 'Region mapping invalid' USING ERRCODE='22023'; END IF;
  definition_value:=body->'definition';source_value:=authority->'profilePin';
  IF action_value='revise' AND definition_value=head.definition AND source_value=head.source_profile_pin THEN
   RAISE EXCEPTION 'Region revision must change its reviewed mapping or source' USING ERRCODE='22023'; END IF;
  next_state:=CASE WHEN action_value='create' THEN 'inactive' ELSE head.state END;
  next_version:=COALESCE(head.definition_version,0)+1;
 ELSE
  IF body->'definition' IS DISTINCT FROM 'null'::JSONB THEN RAISE EXCEPTION 'Region transition invalid' USING ERRCODE='22023'; END IF;
  definition_value:=head.definition;source_value:=head.source_profile_pin;next_version:=head.definition_version;
  IF action_value='activate' AND head.state='inactive' THEN next_state:='active';source_value:=authority->'profilePin';
  ELSIF action_value='deactivate' AND head.state='active' THEN next_state:='inactive';
  ELSIF action_value='revoke' THEN next_state:='revoked';
  ELSE RAISE EXCEPTION 'Region transition unavailable' USING ERRCODE='22023'; END IF;
 END IF;
 -- A fresh activation/revision never silently remaps, drops or adopts a member.
 -- Deactivation/revocation can preserve stale pins under current read authority.
 IF action_value IN('create','revise','activate') AND public.canonical_enterprise_region_v1_locations_current(org,definition_value) IS NOT TRUE THEN
  RAISE EXCEPTION 'Region location mapping changed or unavailable' USING ERRCODE='40001'; END IF;
 SELECT COALESCE(max(organization_revision),0) INTO organization_number FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=org;
 IF organization_number=2147483647 THEN RAISE EXCEPTION 'Company region history bound reached' USING ERRCODE='54000'; END IF;
 basis:=jsonb_build_object('contract','northstar.enterprise.region-review.v1','organizationId',org,'regionId',region_value,
  'action',action_value,'previous',previous_value,'previousState',head.state,'nextState',next_state,
  'definitionVersion',next_version,'definition',definition_value,'sourceProfilePin',source_value,'reason',body->>'reason',
  'companyRegionRevision',organization_number,'authority',authority,'overlapRule','allow_same_company',
  'consequence','Company-local grouping only; no location authorization, assignment, operational record, ownership or upstream effect changes.');
 RETURN basis||jsonb_build_object('reviewDigest',public.canonical_enterprise_region_v1_digest(basis));
END $$;

CREATE FUNCTION public.canonical_enterprise_region_v1_read(org UUID,actor UUID,role_value TEXT,session_value UUID,region_value UUID,mode_value TEXT,before_revision INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; result JSONB; total BIGINT; next_value INTEGER;
BEGIN
 authority:=public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,NULL,FALSE);
 IF mode_value IS NULL OR mode_value NOT IN('catalogue','history') THEN RAISE EXCEPTION 'Region read invalid' USING ERRCODE='22023'; END IF;
 IF mode_value='history' THEN
  IF region_value IS NULL OR (before_revision IS NOT NULL AND before_revision<=0) THEN RAISE EXCEPTION 'Region history scope invalid' USING ERRCODE='22023'; END IF;
  SELECT count(*) INTO total FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=org AND region_id=region_value;
  IF total=0 THEN RAISE EXCEPTION 'Region unavailable' USING ERRCODE='P0002'; END IF;
  SELECT COALESCE(jsonb_agg(public.canonical_enterprise_region_v1_projection(r) ORDER BY r.revision DESC),'[]'::JSONB),min(r.revision)
   INTO result,next_value FROM(SELECT * FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=org AND region_id=region_value
    AND (before_revision IS NULL OR revision<before_revision) ORDER BY revision DESC LIMIT 100)r;
  PERFORM public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,NULL,FALSE);
  RETURN jsonb_build_object('contract','northstar.enterprise.region-definitions.v1','authority',authority,'history',result,'total',total,
   'nextBeforeRevision',CASE WHEN next_value>1 THEN next_value ELSE NULL END,'grantsAccess',FALSE,'operationalScopeChanged',FALSE);
 END IF;
 IF region_value IS NOT NULL OR before_revision IS NOT NULL THEN RAISE EXCEPTION 'Region catalogue scope invalid' USING ERRCODE='22023'; END IF;
 WITH heads AS(SELECT DISTINCT ON(region_id) * FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=org ORDER BY region_id,revision DESC)
 SELECT count(*) INTO total FROM heads;
 WITH heads AS(SELECT DISTINCT ON(region_id) * FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=org ORDER BY region_id,revision DESC)
 SELECT COALESCE(jsonb_agg(public.canonical_enterprise_region_v1_current_projection(r,authority) ORDER BY r.region_id),'[]'::JSONB)
  INTO result FROM(SELECT * FROM heads ORDER BY region_id LIMIT 100)r;
 PERFORM public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,NULL,FALSE);
 RETURN jsonb_build_object('contract','northstar.enterprise.region-definitions.v1','authority',authority,'regions',result,'total',total,
  'truncated',total>100,'overlapRule','allow_same_company','grantsAccess',FALSE,'operationalScopeChanged',FALSE);
END $$;

CREATE FUNCTION public.canonical_enterprise_region_v1_preview(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; plan JSONB;
BEGIN
 IF csrf IS NULL THEN RAISE EXCEPTION 'Current region review authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 plan:=public.canonical_enterprise_region_v1_plan(org,authority,body);
 PERFORM public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 RETURN jsonb_build_object('contract','northstar.enterprise.region-review.v1','plan',plan,
  'review',jsonb_build_object('contract','northstar.enterprise.region-review.v1','digest',plan->'reviewDigest','confirmed',FALSE),
  'grantsAccess',FALSE,'operationalScopeChanged',FALSE);
END $$;

CREATE FUNCTION public.canonical_enterprise_region_v1_commit(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,request_value UUID,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; prior public.canonical_enterprise_region_revisions_v1%ROWTYPE; stored public.canonical_enterprise_region_revisions_v1%ROWTYPE;
 plan JSONB; request_hash TEXT; moment TIMESTAMPTZ; new_id UUID; row_hash TEXT;
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' OR csrf IS NULL OR request_value IS NULL THEN
  RAISE EXCEPTION 'Current region transaction authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,csrf,FALSE);
 IF (public.canonical_enterprise_region_v1_keys(body,ARRAY['contract','action','regionId','expected','definition','reason','authorityBinding','review'])
  AND octet_length(body::TEXT)<=131072 AND public.canonical_enterprise_region_v1_keys(body->'review',ARRAY['contract','digest','confirmed'])
  AND body#>'{review,contract}'=to_jsonb('northstar.enterprise.region-review.v1'::TEXT)
  AND body#>'{review,confirmed}'='true'::JSONB AND jsonb_typeof(body#>'{review,digest}')='string'
  AND length(body#>>'{review,digest}')=64 AND (body#>>'{review,digest}')~'^[0-9a-f]{64}$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Explicit region review confirmation required' USING ERRCODE='22023'; END IF;
 -- Reuse the accepted ordering and real row-version fence covering old290/291
 -- writes. A lock wait must not bless an invisible old location snapshot.
 PERFORM public.canonical_enterprise_assignment_v1_fence(org);
 authority:=public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
 request_hash:=public.canonical_enterprise_region_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=org AND request_key=request_value;
 IF prior.id IS NOT NULL THEN
  IF prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value THEN
   RAISE EXCEPTION 'Region request key already used' USING ERRCODE='40001'; END IF;
  PERFORM public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
  -- Recovery discloses an immutable historical receipt under CURRENT authority.
  -- It does not reevaluate an old effect, reactivate a region or grant a scope.
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_region_v1_projection(prior),
   'historicalReceiptOnly',TRUE,'grantsAccess',FALSE,'operationalScopeChanged',FALSE);
 END IF;
 plan:=public.canonical_enterprise_region_v1_plan(org,authority,body-'review');
 IF body#>>'{review,digest}' IS DISTINCT FROM plan->>'reviewDigest' THEN RAISE EXCEPTION 'Region review changed' USING ERRCODE='40001'; END IF;
 moment:=clock_timestamp();new_id:=gen_random_uuid();
 row_hash:=public.canonical_enterprise_region_v1_digest(jsonb_build_object('organizationId',org,'id',new_id,
  'revision',(plan#>>'{previous,revision}')::INTEGER+1,'organizationRevision',(plan->>'companyRegionRevision')::INTEGER+1,
  'plan',plan,'requestDigest',request_hash,'actorUserId',actor,'sessionId',session_value,
  'recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
 INSERT INTO public.canonical_enterprise_region_revisions_v1(organization_id,region_id,revision,definition_version,organization_revision,id,
  previous_id,previous_digest,action,definition,state,source_profile_pin,reason,request_key,request_digest,request_document,review_digest,
  authority_binding,actor_user_id,actor_session_id,recorded_at,digest)
 VALUES(org,(plan->>'regionId')::UUID,(plan#>>'{previous,revision}')::INTEGER+1,(plan->>'definitionVersion')::INTEGER,
  (plan->>'companyRegionRevision')::INTEGER+1,new_id,(plan#>>'{previous,id}')::UUID,plan#>>'{previous,digest}',plan->>'action',
  plan->'definition',plan->>'nextState',plan->'sourceProfilePin',body->>'reason',request_value,request_hash,body,plan->>'reviewDigest',
  authority->>'binding',actor,session_value,moment,row_hash) RETURNING * INTO stored;
 PERFORM public.canonical_enterprise_region_v1_authority(org,actor,role_value,session_value,csrf,TRUE);
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_region_v1_projection(stored),
  'historicalReceiptOnly',TRUE,'grantsAccess',FALSE,'operationalScopeChanged',FALSE);
END $$;

REVOKE ALL ON TABLE public.canonical_enterprise_region_revisions_v1 FROM PUBLIC;
DO $revoke$
DECLARE f RECORD; runtime_role TEXT:=current_setting('northstar.runtime_role',TRUE);
BEGIN
 IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON TABLE public.canonical_enterprise_region_revisions_v1 FROM %I',runtime_role); END IF;
 FOR f IN SELECT oid::regprocedure AS identity FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'canonical_enterprise_region_v1_%' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',f.identity);
  IF runtime_role IS NOT NULL AND runtime_role<>'' THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.identity,runtime_role); END IF;
 END LOOP;
END $revoke$;
