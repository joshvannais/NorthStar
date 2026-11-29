-- Mission29 Part2E: explicitly additional controlled assurance lane only.
-- No identity-provider setup, key seeding, auth/session rewrite or v1 filtering.
-- All four tables are private FORCE-RLS. Default trust/adapter is EMPTY.

CREATE FUNCTION public.canonical_enterprise_assurance_v1_canonical(v JSONB)
RETURNS TEXT LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result TEXT; kind TEXT:=jsonb_typeof(v);
BEGIN
 IF v IS NULL OR octet_length(v::TEXT)>131072 THEN RAISE EXCEPTION 'Assurance JSON unavailable' USING ERRCODE='22023'; END IF;
 IF kind='object' THEN
  IF EXISTS(SELECT 1 FROM jsonb_object_keys(v)t(key) WHERE key COLLATE "C" !~ '^[A-Za-z_][A-Za-z0-9_]*$') THEN
   RAISE EXCEPTION 'Assurance protocol key unavailable' USING ERRCODE='22023'; END IF;
  SELECT '{'||COALESCE(string_agg(to_jsonb(key)::TEXT||':'||public.canonical_enterprise_assurance_v1_canonical(value),',' ORDER BY key COLLATE "C"),'')||'}' INTO result FROM jsonb_each(v);
 ELSIF kind='array' THEN
  SELECT '['||COALESCE(string_agg(public.canonical_enterprise_assurance_v1_canonical(value),',' ORDER BY ordinal),'')||']' INTO result FROM jsonb_array_elements(v) WITH ORDINALITY t(value,ordinal);
 ELSIF kind='number' THEN
  IF (v::TEXT)::NUMERIC<>trunc((v::TEXT)::NUMERIC) OR abs((v::TEXT)::NUMERIC)>9007199254740991 THEN RAISE EXCEPTION 'Assurance JSON number unavailable' USING ERRCODE='22023'; END IF;
  result:=((v::TEXT)::NUMERIC)::BIGINT::TEXT;
 ELSIF kind IN('string','boolean','null') THEN result:=v::TEXT;
 ELSE RAISE EXCEPTION 'Assurance JSON type unavailable' USING ERRCODE='22023'; END IF;
 RETURN result;
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_digest(v JSONB)
RETURNS TEXT LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT encode(sha256(convert_to(public.canonical_enterprise_assurance_v1_canonical(v),'UTF8')),'hex')
$$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_pads(inner_value BYTEA,outer_value BYTEA)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE ordinal INTEGER;
BEGIN
 IF inner_value IS NULL OR outer_value IS NULL OR octet_length(inner_value)<>64 OR octet_length(outer_value)<>64 THEN RETURN FALSE; END IF;
 FOR ordinal IN 0..63 LOOP
  IF (get_byte(inner_value,ordinal)#get_byte(outer_value,ordinal))<>106 OR (ordinal>=32 AND (get_byte(inner_value,ordinal)<>54 OR get_byte(outer_value,ordinal)<>92)) THEN RETURN FALSE; END IF;
 END LOOP;
 RETURN TRUE;
END $$;
-- RFC2104 HMAC-SHA256 using secret-equivalent pre-expanded pads. No extension.
CREATE FUNCTION public.canonical_enterprise_assurance_v1_hmac(inner_value BYTEA,outer_value BYTEA,message_value TEXT)
RETURNS BYTEA LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN public.canonical_enterprise_assurance_v1_pads(inner_value,outer_value) AND message_value IS NOT NULL AND octet_length(message_value)<=131072
  THEN sha256(outer_value||sha256(inner_value||convert_to(message_value,'UTF8'))) ELSE NULL END
$$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_requirements(v JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(v,ARRAY['minimumFactors','requireFederation','maxAuthenticationAgeSeconds','challengeLifetimeSeconds'])
  AND jsonb_typeof(v->'minimumFactors')='number' AND (v->>'minimumFactors')~'^[23]$' AND jsonb_typeof(v->'requireFederation')='boolean'
  AND jsonb_typeof(v->'maxAuthenticationAgeSeconds')='number' AND (v->>'maxAuthenticationAgeSeconds')~'^[1-9][0-9]{0,3}$'
  AND jsonb_typeof(v->'challengeLifetimeSeconds')='number' AND (v->>'challengeLifetimeSeconds')~'^[1-9][0-9]{0,2}$') IS NOT TRUE THEN RETURN FALSE; END IF;
 RETURN (v->>'maxAuthenticationAgeSeconds')::INTEGER<=3600 AND (v->>'challengeLifetimeSeconds')::INTEGER<=300;
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_definition(v JSONB)
RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT (public.canonical_enterprise_role_v1_keys(v,ARRAY['adapterId','adapterVersion','audience','requirements'])
  AND jsonb_typeof(v->'adapterId')='string' AND (v->>'adapterId')~'^[a-z][a-z0-9_.:-]{0,127}$'
  AND v->'adapterVersion'='1'::JSONB AND jsonb_typeof(v->'audience')='string' AND (v->>'audience')~'^[a-z][a-z0-9_.:-]{0,127}$'
  AND public.canonical_enterprise_assurance_v1_requirements(v->'requirements')) IS TRUE
$$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_facts(v JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE item JSONB; prior_value TEXT; moment TIMESTAMPTZ;
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(v,ARRAY['authenticatedAt','expiresAt','federated','factorKinds'])
  AND jsonb_typeof(v->'authenticatedAt')='string' AND (v->>'authenticatedAt')~'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
  AND jsonb_typeof(v->'expiresAt')='string' AND (v->>'expiresAt')~'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
  AND jsonb_typeof(v->'federated')='boolean' AND jsonb_typeof(v->'factorKinds')='array' AND jsonb_array_length(v->'factorKinds') BETWEEN 1 AND 3) IS NOT TRUE THEN RETURN FALSE; END IF;
 moment:=(v->>'authenticatedAt')::TIMESTAMPTZ;
 IF to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>v->>'authenticatedAt' OR to_char((v->>'expiresAt')::TIMESTAMPTZ AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>v->>'expiresAt'
  OR (v->>'expiresAt')::TIMESTAMPTZ<=moment THEN RETURN FALSE; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(v->'factorKinds') LOOP
  IF jsonb_typeof(item)<>'string' OR item#>>'{}' NOT IN('inherence','knowledge','possession') OR (prior_value IS NOT NULL AND item#>>'{}'<=prior_value) THEN RETURN FALSE; END IF;
  prior_value:=item#>>'{}';
 END LOOP;
 RETURN TRUE;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN FALSE;
END $$;

CREATE TABLE public.canonical_enterprise_assurance_trust_revisions_v1(
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 revision INTEGER NOT NULL CHECK(revision>0),
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 previous_id UUID,
 adapter_id TEXT NOT NULL CHECK(adapter_id~'^[a-z][a-z0-9_.:-]{0,127}$'),
 adapter_version INTEGER NOT NULL CHECK(adapter_version=1),
 key_id UUID NOT NULL,
 audience TEXT NOT NULL CHECK(audience~'^[a-z][a-z0-9_.:-]{0,127}$'),
 tier TEXT NOT NULL CHECK(tier='controlled_fixture'),
 enabled BOOLEAN NOT NULL,
 expires_at TIMESTAMPTZ NOT NULL,
 inner_pad BYTEA NOT NULL,
 outer_pad BYTEA NOT NULL,
 key_fingerprint TEXT NOT NULL CHECK(length(key_fingerprint)=64 AND key_fingerprint~'^[0-9a-f]{64}$'),
 verification_key_fingerprint TEXT NOT NULL CHECK(length(verification_key_fingerprint)=64 AND verification_key_fingerprint~'^[0-9a-f]{64}$'),
 installed_by NAME NOT NULL DEFAULT session_user,
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,revision), UNIQUE(organization_id,id),
 FOREIGN KEY(organization_id,previous_id) REFERENCES public.canonical_enterprise_assurance_trust_revisions_v1(organization_id,id),
 CHECK((revision=1 AND previous_id IS NULL) OR (revision>1 AND previous_id IS NOT NULL)),
 CHECK(public.canonical_enterprise_assurance_v1_pads(inner_pad,outer_pad)),
 CHECK(encode(sha256(inner_pad||outer_pad),'hex')=key_fingerprint)
);
CREATE TABLE public.canonical_enterprise_assurance_policy_revisions_v1(
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 revision INTEGER NOT NULL CHECK(revision>0),
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 previous_id UUID,
 action TEXT NOT NULL CHECK(action IN('set','disable')),
 state TEXT NOT NULL CHECK(state IN('active','disabled')),
 definition JSONB NOT NULL CHECK(public.canonical_enterprise_assurance_v1_definition(definition)),
 actor_user_id UUID NOT NULL,
 membership_id UUID NOT NULL,
 actor_session_id UUID NOT NULL,
 authority_binding TEXT NOT NULL CHECK(length(authority_binding)=64 AND authority_binding~'^[0-9a-f]{64}$'),
 request_key UUID NOT NULL,
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest~'^[0-9a-f]{64}$'),
 review_digest TEXT NOT NULL CHECK(length(review_digest)=64 AND review_digest~'^[0-9a-f]{64}$'),
 reason TEXT NOT NULL CHECK(public.canonical_enterprise_role_v1_text(to_jsonb(reason),2000,FALSE)),
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,revision), UNIQUE(organization_id,id), UNIQUE(organization_id,request_key),
 FOREIGN KEY(organization_id,previous_id) REFERENCES public.canonical_enterprise_assurance_policy_revisions_v1(organization_id,id),
 CHECK((revision=1 AND previous_id IS NULL AND action='set') OR (revision>1 AND previous_id IS NOT NULL)),
 CHECK((action='set' AND state='active') OR (action='disable' AND state='disabled'))
);
CREATE TABLE public.canonical_enterprise_assurance_session_events_v1(
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 challenge_id UUID NOT NULL,
 revision INTEGER NOT NULL CHECK(revision IN(1,2)),
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 previous_id UUID,
 kind TEXT NOT NULL CHECK(kind IN('challenge','evidence')),
 actor_user_id UUID NOT NULL,
 membership_id UUID NOT NULL,
 actor_session_id UUID NOT NULL,
 authority_binding TEXT NOT NULL CHECK(length(authority_binding)=64 AND authority_binding~'^[0-9a-f]{64}$'),
 policy_revision_id UUID NOT NULL,
 trust_revision_id UUID NOT NULL,
 nonce UUID NOT NULL,
 challenge_document JSONB NOT NULL CHECK(jsonb_typeof(challenge_document)='object'),
 assertion_id UUID,
 assertion_digest TEXT CHECK(assertion_digest IS NULL OR (length(assertion_digest)=64 AND assertion_digest~'^[0-9a-f]{64}$')),
 facts JSONB CHECK(facts IS NULL OR public.canonical_enterprise_assurance_v1_facts(facts)),
 expires_at TIMESTAMPTZ NOT NULL,
 request_key UUID NOT NULL,
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest~'^[0-9a-f]{64}$'),
 reason TEXT NOT NULL CHECK(public.canonical_enterprise_role_v1_text(to_jsonb(reason),2000,FALSE)),
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,challenge_id,revision), UNIQUE(organization_id,id), UNIQUE(organization_id,challenge_id,id), UNIQUE(organization_id,request_key), UNIQUE(organization_id,assertion_id),
 FOREIGN KEY(organization_id,challenge_id,previous_id) REFERENCES public.canonical_enterprise_assurance_session_events_v1(organization_id,challenge_id,id),
 FOREIGN KEY(organization_id,policy_revision_id) REFERENCES public.canonical_enterprise_assurance_policy_revisions_v1(organization_id,id),
 FOREIGN KEY(organization_id,trust_revision_id) REFERENCES public.canonical_enterprise_assurance_trust_revisions_v1(organization_id,id),
 CHECK((revision=1 AND kind='challenge' AND previous_id IS NULL AND assertion_id IS NULL AND assertion_digest IS NULL AND facts IS NULL)
  OR (revision=2 AND kind='evidence' AND previous_id IS NOT NULL AND assertion_id IS NOT NULL AND assertion_digest IS NOT NULL AND facts IS NOT NULL))
);
CREATE TABLE public.canonical_enterprise_assurance_uses_v1(
 organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
 request_key UUID NOT NULL,
 id UUID NOT NULL DEFAULT gen_random_uuid(),
 actor_user_id UUID NOT NULL,
 membership_id UUID NOT NULL,
 actor_session_id UUID NOT NULL,
 authority_binding TEXT NOT NULL CHECK(length(authority_binding)=64 AND authority_binding~'^[0-9a-f]{64}$'),
 policy_revision_id UUID NOT NULL,
 trust_revision_id UUID NOT NULL,
 evidence_revision_id UUID NOT NULL,
 governance_revision_id UUID NOT NULL,
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest~'^[0-9a-f]{64}$'),
 review_digest TEXT NOT NULL CHECK(length(review_digest)=64 AND review_digest~'^[0-9a-f]{64}$'),
 assertion_digest TEXT NOT NULL CHECK(length(assertion_digest)=64 AND assertion_digest~'^[0-9a-f]{64}$'),
 adapter_descriptor JSONB NOT NULL CHECK(jsonb_typeof(adapter_descriptor)='object'),
 facts JSONB NOT NULL CHECK(public.canonical_enterprise_assurance_v1_facts(facts)),
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest~'^[0-9a-f]{64}$'),
 PRIMARY KEY(organization_id,request_key), UNIQUE(organization_id,id),
 FOREIGN KEY(organization_id,policy_revision_id) REFERENCES public.canonical_enterprise_assurance_policy_revisions_v1(organization_id,id),
 FOREIGN KEY(organization_id,trust_revision_id) REFERENCES public.canonical_enterprise_assurance_trust_revisions_v1(organization_id,id),
 FOREIGN KEY(organization_id,evidence_revision_id) REFERENCES public.canonical_enterprise_assurance_session_events_v1(organization_id,id),
 FOREIGN KEY(organization_id,governance_revision_id) REFERENCES public.canonical_enterprise_delegation_revisions_v1(organization_id,id)
);
CREATE FUNCTION public.canonical_enterprise_assurance_v1_immutable()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Assurance history is immutable' USING ERRCODE='42501'; END $$;
DO $private_tables$
DECLARE name_value TEXT;
BEGIN
 FOREACH name_value IN ARRAY ARRAY['canonical_enterprise_assurance_trust_revisions_v1','canonical_enterprise_assurance_policy_revisions_v1','canonical_enterprise_assurance_session_events_v1','canonical_enterprise_assurance_uses_v1'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',name_value);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',name_value);
  EXECUTE format('CREATE POLICY %I ON public.%I USING(organization_id::TEXT=current_setting(''northstar.enterprise_assurance_company_id'',TRUE)) WITH CHECK(organization_id::TEXT=current_setting(''northstar.enterprise_assurance_company_id'',TRUE))',name_value||'_tenant',name_value);
  EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE OR TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.canonical_enterprise_assurance_v1_immutable()',name_value||'_immutable',name_value);
  EXECUTE format('CREATE TRIGGER %I AFTER INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION public.canonical_enterprise_assignment_v1_touch()',name_value||'_fence',name_value);
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC',name_value);
 END LOOP;
END $private_tables$;

CREATE FUNCTION public.canonical_enterprise_assurance_v1_pin(id_value UUID,revision_value INTEGER,digest_value TEXT)
RETURNS JSONB LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('id',id_value,'revision',COALESCE(revision_value,0),'digest',digest_value)
$$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_authority(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,manage BOOLEAN,locked BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; tuple_versions JSONB;
BEGIN
 authority:=public.canonical_enterprise_assignment_v1_authority(org,actor,role_value,session_value,csrf,manage,locked);
 -- Additional short-lived assurance invalidates on identity tuple replacement,
 -- including revoke/restore ABA, without rewriting any accepted auth source.
 SELECT jsonb_build_array(u.xmin::TEXT,m.xmin::TEXT,s.xmin::TEXT) INTO tuple_versions
 FROM public.auth_sessions s JOIN public.users u ON u.id=s.user_id AND u.organization_id=s.organization_id
 JOIN public.organization_memberships m ON m.id=s.membership_id AND m.user_id=u.id AND m.organization_id=s.organization_id
 WHERE s.id=session_value AND s.user_id=actor AND s.organization_id=org;
 IF tuple_versions IS NULL THEN RAISE EXCEPTION 'Current assurance identity version unavailable' USING ERRCODE='42501'; END IF;
 PERFORM set_config('northstar.enterprise_assurance_company_id',org::TEXT,TRUE);
 RETURN jsonb_build_object('contract','northstar.enterprise.assurance-authority.v1','subject',authority->'subject',
  'binding',public.canonical_enterprise_assurance_v1_digest(jsonb_build_array('northstar.enterprise.assurance-authority.v1',authority->>'binding',tuple_versions)));
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_descriptor(r public.canonical_enterprise_assurance_trust_revisions_v1)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('contract','northstar.enterprise.assurance-adapter.v1','adapterId',r.adapter_id,'adapterVersion',r.adapter_version,
  'keyId',r.key_id,'audience',r.audience,'tier',r.tier,'keyFingerprint',r.key_fingerprint,'verificationKeyFingerprint',r.verification_key_fingerprint)
$$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_trust(org UUID,definition_value JSONB,pin_value JSONB,live BOOLEAN)
RETURNS public.canonical_enterprise_assurance_trust_revisions_v1 LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result public.canonical_enterprise_assurance_trust_revisions_v1%ROWTYPE;
BEGIN
 SELECT * INTO result FROM public.canonical_enterprise_assurance_trust_revisions_v1 WHERE organization_id=org ORDER BY revision DESC LIMIT 1;
 IF live IS NULL OR result.id IS NULL OR pin_value IS DISTINCT FROM public.canonical_enterprise_assurance_v1_pin(result.id,result.revision,result.digest)
  OR definition_value->>'adapterId' IS DISTINCT FROM result.adapter_id OR definition_value->'adapterVersion' IS DISTINCT FROM to_jsonb(result.adapter_version)
  OR definition_value->>'audience' IS DISTINCT FROM result.audience THEN RAISE EXCEPTION 'Current assurance trust unavailable' USING ERRCODE='55000'; END IF;
 IF live AND (result.enabled AND result.expires_at>clock_timestamp() AND result.tier='controlled_fixture'
  AND inet_server_addr() IN('127.0.0.1'::INET,'::1'::INET) AND current_database()~'^northstar_m19_[a-z0-9_]+$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Controlled assurance trust is unavailable in this environment' USING ERRCODE='55000'; END IF;
 RETURN result;
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_policy(org UUID,pin_value JSONB,active BOOLEAN)
RETURNS public.canonical_enterprise_assurance_policy_revisions_v1 LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE;
BEGIN
 SELECT * INTO result FROM public.canonical_enterprise_assurance_policy_revisions_v1 WHERE organization_id=org ORDER BY revision DESC LIMIT 1;
 IF active IS NULL OR result.id IS NULL OR pin_value IS DISTINCT FROM public.canonical_enterprise_assurance_v1_pin(result.id,result.revision,result.digest) THEN
  RAISE EXCEPTION 'Current assurance policy changed or unavailable' USING ERRCODE='40001'; END IF;
 IF active AND result.state<>'active' THEN RAISE EXCEPTION 'Current assurance policy is disabled' USING ERRCODE='55000'; END IF;
 RETURN result;
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_policy_projection(r public.canonical_enterprise_assurance_policy_revisions_v1)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('pin',public.canonical_enterprise_assurance_v1_pin(r.id,r.revision,r.digest),'state',r.state,'action',r.action,
  'definition',r.definition,'target',jsonb_build_object('contract','northstar.enterprise.delegation-governance.v1','action','execute'),
  'actorUserId',r.actor_user_id,'reason',r.reason,'recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'authorization','not_evaluated','appliesToExistingV1Consumers',FALSE)
$$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_event_projection(r public.canonical_enterprise_assurance_session_events_v1)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('challengeId',r.challenge_id,'pin',public.canonical_enterprise_assurance_v1_pin(r.id,r.revision,r.digest),'kind',r.kind,
  'policyRevisionId',r.policy_revision_id,'trustRevisionId',r.trust_revision_id,'expiresAt',to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'evidenceTier','controlled_fixture','facts',r.facts,'authorization','not_evaluated','notReusable',TRUE)
$$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_read(org UUID,actor UUID,role_value TEXT,session_value UUID,mode TEXT,before_revision INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; policy_value public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE; trust_value public.canonical_enterprise_assurance_trust_revisions_v1%ROWTYPE;
 result JSONB; available BOOLEAN:=FALSE;
BEGIN
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,NULL,FALSE,FALSE);
 IF mode IS NULL OR mode NOT IN('policy','policy_history','session') OR (mode IN('policy','policy_history') AND role_value NOT IN('owner','admin')) THEN
  RAISE EXCEPTION 'Assurance read scope unavailable' USING ERRCODE='42501'; END IF;
 IF (mode<>'policy_history' AND before_revision IS NOT NULL) OR (before_revision IS NOT NULL AND before_revision<1) THEN RAISE EXCEPTION 'Assurance read cursor invalid' USING ERRCODE='22023'; END IF;
 SELECT * INTO policy_value FROM public.canonical_enterprise_assurance_policy_revisions_v1 WHERE organization_id=org ORDER BY revision DESC LIMIT 1;
 IF mode='policy_history' THEN
  SELECT COALESCE(jsonb_agg(public.canonical_enterprise_assurance_v1_policy_projection(r) ORDER BY revision DESC),'[]'::JSONB) INTO result
   FROM(SELECT * FROM public.canonical_enterprise_assurance_policy_revisions_v1 WHERE organization_id=org AND (before_revision IS NULL OR revision<before_revision) ORDER BY revision DESC LIMIT 100)r;
  RETURN jsonb_build_object('contract','northstar.enterprise.assurance-policy.v1','authority',authority,'history',result,'authorization','not_evaluated');
 END IF;
 IF mode='policy' THEN RETURN jsonb_build_object('contract','northstar.enterprise.assurance-policy.v1','authority',authority,'policy',CASE WHEN policy_value.id IS NULL THEN NULL ELSE public.canonical_enterprise_assurance_v1_policy_projection(policy_value) END,'authorization','not_evaluated'); END IF;
 SELECT * INTO trust_value FROM public.canonical_enterprise_assurance_trust_revisions_v1 WHERE organization_id=org ORDER BY revision DESC LIMIT 1;
 IF policy_value.id IS NOT NULL AND policy_value.state='active' AND trust_value.id IS NOT NULL THEN
  BEGIN
   PERFORM public.canonical_enterprise_assurance_v1_trust(org,policy_value.definition,public.canonical_enterprise_assurance_v1_pin(trust_value.id,trust_value.revision,trust_value.digest),TRUE); available:=TRUE;
  EXCEPTION WHEN object_not_in_prerequisite_state THEN available:=FALSE;
  END;
 END IF;
 SELECT COALESCE(jsonb_agg(public.canonical_enterprise_assurance_v1_event_projection(r) ORDER BY r.recorded_at DESC,r.id),'[]'::JSONB) INTO result FROM(
  SELECT DISTINCT ON(challenge_id) * FROM public.canonical_enterprise_assurance_session_events_v1 WHERE organization_id=org AND actor_user_id=actor AND actor_session_id=session_value ORDER BY challenge_id,revision DESC LIMIT 100)r;
 RETURN jsonb_build_object('contract','northstar.enterprise.assurance.v1','authority',authority,
  -- Own-session discovery exposes the exact requirements/pin, not the
  -- administrative review note, actor or timestamp from policy/history reads.
  'policy',CASE WHEN policy_value.id IS NULL THEN NULL ELSE jsonb_build_object('pin',public.canonical_enterprise_assurance_v1_pin(policy_value.id,policy_value.revision,policy_value.digest),
   'state',policy_value.state,'definition',policy_value.definition,'authorization','not_evaluated','appliesToExistingV1Consumers',FALSE) END,
  'trust',CASE WHEN trust_value.id IS NULL THEN NULL ELSE jsonb_build_object('pin',public.canonical_enterprise_assurance_v1_pin(trust_value.id,trust_value.revision,trust_value.digest),'adapter',public.canonical_enterprise_assurance_v1_descriptor(trust_value)) END,
  'controlledTrustAvailable',available,'evidence',result,'authorization','not_evaluated','providerFederationDemonstrated',FALSE);
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_policy_plan(org UUID,authority JSONB,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE head public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE; previous JSONB; definition_value JSONB; result JSONB;
BEGIN
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','action','expected','definition','authorityBinding','reason'])
  AND body->>'contract'='northstar.enterprise.assurance-policy.v1' AND body->>'action' IN('set','disable')
  AND public.canonical_enterprise_role_v1_pin(body->'expected',body->>'action'='set') AND public.canonical_enterprise_role_v1_text(body->'reason',2000,FALSE)
  AND jsonb_typeof(body->'authorityBinding')='string' AND (body->>'authorityBinding')~'^[0-9a-f]{64}$') IS NOT TRUE THEN RAISE EXCEPTION 'Assurance policy request invalid' USING ERRCODE='22023'; END IF;
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Assurance policy authority changed' USING ERRCODE='40001'; END IF;
 SELECT * INTO head FROM public.canonical_enterprise_assurance_policy_revisions_v1 WHERE organization_id=org ORDER BY revision DESC LIMIT 1;
 previous:=public.canonical_enterprise_assurance_v1_pin(head.id,head.revision,head.digest);
 IF body->'expected' IS DISTINCT FROM previous THEN RAISE EXCEPTION 'Assurance policy head changed' USING ERRCODE='40001'; END IF;
 IF body->>'action'='set' THEN
  IF public.canonical_enterprise_assurance_v1_definition(body->'definition') IS NOT TRUE THEN RAISE EXCEPTION 'Assurance policy definition invalid' USING ERRCODE='22023'; END IF;
  definition_value:=body->'definition';
 ELSE
  IF head.id IS NULL OR head.state<>'active' OR body->'definition'<>'null'::JSONB THEN RAISE EXCEPTION 'Active assurance policy required' USING ERRCODE='22023'; END IF;
  definition_value:=head.definition;
 END IF;
 result:=jsonb_build_object('contract','northstar.enterprise.assurance-policy-review.v1','previous',previous,'action',body->'action','definition',definition_value,
  'authorityBinding',authority->>'binding','reason',body->'reason','target',jsonb_build_object('contract','northstar.enterprise.delegation-governance.v1','action','execute'));
 RETURN result||jsonb_build_object('reviewDigest',public.canonical_enterprise_assurance_v1_digest(result));
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_policy_preview(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; plan JSONB;
BEGIN
 IF csrf IS NULL THEN RAISE EXCEPTION 'Current assurance policy review authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,TRUE,FALSE);
 plan:=public.canonical_enterprise_assurance_v1_policy_plan(org,authority,body);
 RETURN jsonb_build_object('contract','northstar.enterprise.assurance-policy-review.v1','plan',plan,'review',jsonb_build_object('contract','northstar.enterprise.assurance-policy-review.v1','digest',plan->'reviewDigest','confirmed',FALSE),'authorization','not_evaluated');
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_policy_commit(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,key_value UUID,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; prior public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE; stored public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE;
 core JSONB; plan JSONB; request_hash TEXT; row_id UUID; moment TIMESTAMPTZ; ordinal INTEGER;
BEGIN
 IF csrf IS NULL OR key_value IS NULL THEN RAISE EXCEPTION 'Current assurance policy transaction unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,TRUE,FALSE);
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','action','expected','definition','authorityBinding','reason','review'])
  AND public.canonical_enterprise_role_v1_keys(body->'review',ARRAY['contract','digest','confirmed']) AND body#>>'{review,contract}'='northstar.enterprise.assurance-policy-review.v1'
  AND body#>'{review,confirmed}'='true'::JSONB AND jsonb_typeof(body#>'{review,digest}')='string' AND (body#>>'{review,digest}')~'^[0-9a-f]{64}$') IS NOT TRUE THEN RAISE EXCEPTION 'Explicit assurance policy review required' USING ERRCODE='22023'; END IF;
 PERFORM public.canonical_enterprise_assignment_v1_fence(org);
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,TRUE,TRUE);
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Current assurance policy binding changed' USING ERRCODE='40001'; END IF;
 request_hash:=public.canonical_enterprise_assurance_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_assurance_policy_revisions_v1 WHERE organization_id=org AND request_key=key_value;
 IF prior.id IS NOT NULL THEN
  IF prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value THEN RAISE EXCEPTION 'Assurance policy key already used' USING ERRCODE='40001'; END IF;
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_assurance_v1_policy_projection(prior),'authorization','not_evaluated');
 END IF;
 core:=body-'review';plan:=public.canonical_enterprise_assurance_v1_policy_plan(org,authority,core);
 IF body#>>'{review,digest}' IS DISTINCT FROM plan->>'reviewDigest' THEN RAISE EXCEPTION 'Assurance policy review changed' USING ERRCODE='40001'; END IF;
 ordinal:=(plan#>>'{previous,revision}')::INTEGER;IF ordinal=2147483647 THEN RAISE EXCEPTION 'Assurance policy history bound reached' USING ERRCODE='54000'; END IF;
 row_id:=gen_random_uuid();moment:=clock_timestamp();
 INSERT INTO public.canonical_enterprise_assurance_policy_revisions_v1(organization_id,revision,id,previous_id,action,state,definition,actor_user_id,membership_id,actor_session_id,authority_binding,request_key,request_digest,review_digest,reason,recorded_at,digest)
 VALUES(org,ordinal+1,row_id,(plan#>>'{previous,id}')::UUID,body->>'action',CASE body->>'action' WHEN 'set' THEN 'active' ELSE 'disabled' END,plan->'definition',actor,(authority#>>'{subject,membershipId}')::UUID,session_value,authority->>'binding',key_value,request_hash,plan->>'reviewDigest',body->>'reason',moment,
  public.canonical_enterprise_assurance_v1_digest(jsonb_build_object('organizationId',org,'id',row_id,'plan',plan,'requestDigest',request_hash,'actorUserId',actor,'sessionId',session_value,'recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))) RETURNING * INTO stored;
 PERFORM public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,TRUE,TRUE);
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_assurance_v1_policy_projection(stored),'authorization','not_evaluated');
END $$;

CREATE FUNCTION public.canonical_enterprise_assurance_v1_challenge(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,key_value UUID,body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; policy_value public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE; trust_value public.canonical_enterprise_assurance_trust_revisions_v1%ROWTYPE;
 prior public.canonical_enterprise_assurance_session_events_v1%ROWTYPE; stored public.canonical_enterprise_assurance_session_events_v1%ROWTYPE;
 request_hash TEXT; row_hash TEXT; document_value JSONB; row_id UUID; nonce_value UUID; moment TIMESTAMPTZ; expiry TIMESTAMPTZ; access_expiry TIMESTAMPTZ;
BEGIN
 IF csrf IS NULL OR key_value IS NULL THEN RAISE EXCEPTION 'Current assurance challenge authority unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,FALSE);
 IF (public.canonical_enterprise_role_v1_keys(body,ARRAY['contract','challengeId','policyPin','trustPin','authorityBinding','reason'])
  AND body->>'contract'='northstar.enterprise.assurance.v1' AND jsonb_typeof(body->'challengeId')='string' AND public.canonical_enterprise_role_v1_uuid(body->>'challengeId')
  AND public.canonical_enterprise_role_v1_pin(body->'policyPin',FALSE) AND public.canonical_enterprise_role_v1_pin(body->'trustPin',FALSE)
  AND public.canonical_enterprise_role_v1_text(body->'reason',2000,FALSE) AND body->>'authorityBinding'=authority->>'binding') IS NOT TRUE THEN RAISE EXCEPTION 'Assurance challenge request invalid' USING ERRCODE='22023'; END IF;
 PERFORM public.canonical_enterprise_assignment_v1_fence(org);
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Assurance session changed' USING ERRCODE='40001'; END IF;
 policy_value:=public.canonical_enterprise_assurance_v1_policy(org,body->'policyPin',TRUE);
 trust_value:=public.canonical_enterprise_assurance_v1_trust(org,policy_value.definition,body->'trustPin',TRUE);
 request_hash:=public.canonical_enterprise_assurance_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_assurance_session_events_v1 WHERE organization_id=org AND request_key=key_value;
 IF prior.id IS NOT NULL THEN
  IF prior.kind<>'challenge' OR prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value OR prior.authority_binding<>authority->>'binding'
   OR prior.policy_revision_id<>policy_value.id OR prior.trust_revision_id<>trust_value.id OR prior.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Assurance challenge recovery unavailable' USING ERRCODE='40001'; END IF;
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_assurance_v1_event_projection(prior),'challenge',prior.challenge_document,'authorization','not_evaluated');
 END IF;
 IF EXISTS(SELECT 1 FROM public.canonical_enterprise_assurance_session_events_v1 WHERE organization_id=org AND challenge_id=(body->>'challengeId')::UUID) THEN RAISE EXCEPTION 'Assurance challenge identity already used' USING ERRCODE='40001'; END IF;
 moment:=date_trunc('milliseconds',clock_timestamp());SELECT access_expires_at INTO access_expiry FROM public.auth_sessions WHERE id=session_value AND user_id=actor AND organization_id=org;
 expiry:=date_trunc('milliseconds',LEAST(moment+make_interval(secs=>(policy_value.definition#>>'{requirements,challengeLifetimeSeconds}')::INTEGER),access_expiry,trust_value.expires_at));
 IF expiry<=clock_timestamp() THEN RAISE EXCEPTION 'Assurance challenge lifetime unavailable' USING ERRCODE='42501'; END IF;
 row_id:=gen_random_uuid();nonce_value:=gen_random_uuid();
 document_value:=jsonb_build_object('contract','northstar.enterprise.assurance-challenge.v1','challengeId',body->'challengeId','policyPin',body->'policyPin','trustPin',body->'trustPin',
  'organizationId',org,'actorUserId',actor,'membershipId',authority#>'{subject,membershipId}','sessionId',session_value,'authorityBinding',authority->>'binding','nonce',nonce_value,
  'adapter',public.canonical_enterprise_assurance_v1_descriptor(trust_value),'createdAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'expiresAt',to_char(expiry AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'requirements',policy_value.definition->'requirements');
 row_hash:=public.canonical_enterprise_assurance_v1_digest(jsonb_build_object('organizationId',org,'id',row_id,'revision',1,'challenge',document_value,'requestDigest',request_hash,'reason',body->'reason'));
 document_value:=document_value||jsonb_build_object('challengePin',public.canonical_enterprise_assurance_v1_pin(row_id,1,row_hash));
 INSERT INTO public.canonical_enterprise_assurance_session_events_v1(organization_id,challenge_id,revision,id,kind,actor_user_id,membership_id,actor_session_id,authority_binding,policy_revision_id,trust_revision_id,nonce,challenge_document,expires_at,request_key,request_digest,reason,recorded_at,digest)
 VALUES(org,(body->>'challengeId')::UUID,1,row_id,'challenge',actor,(authority#>>'{subject,membershipId}')::UUID,session_value,authority->>'binding',policy_value.id,trust_value.id,nonce_value,document_value,expiry,key_value,request_hash,body->>'reason',moment,row_hash) RETURNING * INTO stored;
 PERFORM public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
 IF expiry<=clock_timestamp() THEN RAISE EXCEPTION 'Assurance challenge expired before commit' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_assurance_v1_event_projection(stored),'challenge',document_value,'authorization','not_evaluated');
END $$;

CREATE FUNCTION public.canonical_enterprise_assurance_v1_context(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,authority JSONB,action_value TEXT,key_value UUID,body JSONB,facts_value JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE policy_value public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE; trust_value public.canonical_enterprise_assurance_trust_revisions_v1%ROWTYPE;
 challenge_value public.canonical_enterprise_assurance_session_events_v1%ROWTYPE; evidence_value public.canonical_enterprise_assurance_session_events_v1%ROWTYPE;
 token JSONB; payload JSONB; expected_fields TEXT[]; evidence_pin JSONB:='null'::JSONB; assertion_hash TEXT; document_value JSONB; moment TIMESTAMPTZ;
BEGIN
 IF csrf IS NULL OR action_value IS NULL OR action_value NOT IN('complete','preview_execute','execute') OR ((action_value='preview_execute')<>(key_value IS NULL)) THEN RAISE EXCEPTION 'Assurance verification context invalid' USING ERRCODE='22023'; END IF;
 expected_fields:=CASE WHEN action_value='complete' THEN ARRAY['contract','challengeId','expected','policyPin','trustPin','authorityBinding','assertion','reason']
  WHEN action_value='preview_execute' THEN ARRAY['contract','challengeId','expectedEvidence','policyPin','trustPin','authorityBinding','assertion','request','reason']
  ELSE ARRAY['contract','challengeId','expectedEvidence','policyPin','trustPin','authorityBinding','assertion','request','reason','review'] END;
 IF (public.canonical_enterprise_role_v1_keys(body,expected_fields) AND octet_length(body::TEXT)<=131072
  AND body->>'contract'=CASE WHEN action_value='complete' THEN 'northstar.enterprise.assurance.v1' ELSE 'northstar.enterprise.assurance-use.v1' END
  AND jsonb_typeof(body->'challengeId')='string' AND public.canonical_enterprise_role_v1_uuid(body->>'challengeId')
  AND public.canonical_enterprise_role_v1_pin(body->'policyPin',FALSE) AND public.canonical_enterprise_role_v1_pin(body->'trustPin',FALSE)
  AND public.canonical_enterprise_role_v1_text(body->'reason',2000,FALSE) AND public.canonical_enterprise_role_v1_keys(body->'assertion',ARRAY['payload','signature'])
  AND jsonb_typeof(body#>'{assertion,signature}')='string' AND (body#>>'{assertion,signature}')~'^[A-Za-z0-9_-]{86}$'
  AND public.canonical_enterprise_role_v1_keys(body#>'{assertion,payload}',ARRAY['contract','challenge','assertionId','authenticatedAt','expiresAt','federated','factorKinds'])
  AND body#>>'{assertion,payload,contract}'='northstar.enterprise.assurance-assertion.v1'
  AND jsonb_typeof(body#>'{assertion,payload,assertionId}')='string' AND public.canonical_enterprise_role_v1_uuid(body#>>'{assertion,payload,assertionId}')
  AND public.canonical_enterprise_assurance_v1_facts(facts_value)) IS NOT TRUE THEN RAISE EXCEPTION 'Assurance exact assertion context invalid' USING ERRCODE='22023'; END IF;
 IF body->>'authorityBinding' IS DISTINCT FROM authority->>'binding' THEN RAISE EXCEPTION 'Assurance verification authority changed' USING ERRCODE='40001'; END IF;
 policy_value:=public.canonical_enterprise_assurance_v1_policy(org,body->'policyPin',TRUE);
 trust_value:=public.canonical_enterprise_assurance_v1_trust(org,policy_value.definition,body->'trustPin',TRUE);
 SELECT * INTO challenge_value FROM public.canonical_enterprise_assurance_session_events_v1 WHERE organization_id=org AND challenge_id=(body->>'challengeId')::UUID AND revision=1;
 IF challenge_value.id IS NULL OR challenge_value.actor_user_id<>actor OR challenge_value.actor_session_id<>session_value OR challenge_value.membership_id<>(authority#>>'{subject,membershipId}')::UUID
  OR challenge_value.authority_binding<>authority->>'binding' OR challenge_value.policy_revision_id<>policy_value.id OR challenge_value.trust_revision_id<>trust_value.id THEN
  RAISE EXCEPTION 'Exact assurance challenge unavailable' USING ERRCODE='42501'; END IF;
 token:=body->'assertion';payload:=token->'payload';assertion_hash:=public.canonical_enterprise_assurance_v1_digest(token);
 IF payload->'challenge' IS DISTINCT FROM challenge_value.challenge_document OR payload->'challenge'->'adapter' IS DISTINCT FROM public.canonical_enterprise_assurance_v1_descriptor(trust_value)
  OR facts_value IS DISTINCT FROM jsonb_build_object('authenticatedAt',payload->'authenticatedAt','expiresAt',payload->'expiresAt','federated',payload->'federated','factorKinds',payload->'factorKinds') THEN
  RAISE EXCEPTION 'Assurance assertion source mismatch' USING ERRCODE='42501'; END IF;
 moment:=clock_timestamp();
 IF challenge_value.expires_at<=moment OR (facts_value->>'expiresAt')::TIMESTAMPTZ<=moment OR (facts_value->>'expiresAt')::TIMESTAMPTZ>challenge_value.expires_at
  OR (facts_value->>'authenticatedAt')::TIMESTAMPTZ>moment OR moment-(facts_value->>'authenticatedAt')::TIMESTAMPTZ>make_interval(secs=>(policy_value.definition#>>'{requirements,maxAuthenticationAgeSeconds}')::INTEGER)
  OR jsonb_array_length(facts_value->'factorKinds')<(policy_value.definition#>>'{requirements,minimumFactors}')::INTEGER
  OR ((policy_value.definition#>>'{requirements,requireFederation}')::BOOLEAN AND facts_value->'federated'<>'true'::JSONB) THEN
  RAISE EXCEPTION 'Current adapter-attested facts do not satisfy assurance policy' USING ERRCODE='42501'; END IF;
 IF action_value='complete' THEN
  IF body->'expected' IS DISTINCT FROM public.canonical_enterprise_assurance_v1_pin(challenge_value.id,challenge_value.revision,challenge_value.digest) THEN RAISE EXCEPTION 'Assurance challenge pin changed' USING ERRCODE='40001'; END IF;
 ELSE
  IF (jsonb_typeof(body->'request')='object' AND body#>>'{request,contract}'='northstar.enterprise.delegation-governance.v1' AND body#>>'{request,action}'='execute') IS NOT TRUE THEN RAISE EXCEPTION 'Unsupported assured operation' USING ERRCODE='22023'; END IF;
  SELECT * INTO evidence_value FROM public.canonical_enterprise_assurance_session_events_v1 WHERE organization_id=org AND challenge_id=challenge_value.challenge_id AND revision=2;
  evidence_pin:=public.canonical_enterprise_assurance_v1_pin(evidence_value.id,evidence_value.revision,evidence_value.digest);
  IF evidence_value.id IS NULL OR body->'expectedEvidence' IS DISTINCT FROM evidence_pin OR evidence_value.actor_user_id<>actor OR evidence_value.actor_session_id<>session_value
   OR evidence_value.assertion_digest<>assertion_hash OR evidence_value.facts IS DISTINCT FROM facts_value OR evidence_value.authority_binding<>authority->>'binding'
   OR evidence_value.policy_revision_id<>policy_value.id OR evidence_value.trust_revision_id<>trust_value.id THEN RAISE EXCEPTION 'Exact assurance evidence unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 document_value:=jsonb_build_object('contract','northstar.enterprise.assurance-bridge.v1','action',action_value,'challenge',challenge_value.challenge_document,
  'evidencePin',evidence_pin,'requestKey',key_value,'requestDigest',public.canonical_enterprise_assurance_v1_digest(body),'assertionDigest',assertion_hash,
  'facts',facts_value,'adapter',public.canonical_enterprise_assurance_v1_descriptor(trust_value));
 RETURN jsonb_build_object('challenge',challenge_value.challenge_document,'evidencePin',evidence_pin,'bridgeDocument',document_value::TEXT,'authorization','not_evaluated');
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_verification_context(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,action_value TEXT,key_value UUID,body JSONB,facts_value JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB;
BEGIN
 IF csrf IS NULL THEN RAISE EXCEPTION 'Current assurance verification unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,FALSE);
 RETURN public.canonical_enterprise_assurance_v1_context(org,actor,role_value,session_value,csrf,authority,action_value,key_value,body,facts_value);
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_bridge(org UUID,definition_value JSONB,trust_pin JSONB,context JSONB,mac_value TEXT)
RETURNS VOID LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE trust_value public.canonical_enterprise_assurance_trust_revisions_v1%ROWTYPE; expected BYTEA; supplied BYTEA; different INTEGER:=0; ordinal INTEGER;
BEGIN
 IF mac_value IS NULL OR length(mac_value)<>64 OR mac_value!~'^[0-9a-f]{64}$' OR jsonb_typeof(context->'bridgeDocument')<>'string' THEN RAISE EXCEPTION 'Trusted assurance verification required' USING ERRCODE='42501'; END IF;
 trust_value:=public.canonical_enterprise_assurance_v1_trust(org,definition_value,trust_pin,TRUE);
 expected:=public.canonical_enterprise_assurance_v1_hmac(trust_value.inner_pad,trust_value.outer_pad,context->>'bridgeDocument');supplied:=decode(mac_value,'hex');
 IF expected IS NULL OR octet_length(expected)<>32 OR octet_length(supplied)<>32 THEN RAISE EXCEPTION 'Trusted assurance verification unavailable' USING ERRCODE='42501'; END IF;
 FOR ordinal IN 0..31 LOOP different:=different | (get_byte(expected,ordinal)#get_byte(supplied,ordinal)); END LOOP;
 IF different<>0 THEN RAISE EXCEPTION 'Trusted assurance verification unavailable' USING ERRCODE='42501'; END IF;
END $$;

CREATE FUNCTION public.canonical_enterprise_assurance_v1_complete(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,key_value UUID,body JSONB,facts_value JSONB,mac_value TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; context JSONB; policy_value public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE;
 challenge_value public.canonical_enterprise_assurance_session_events_v1%ROWTYPE; prior public.canonical_enterprise_assurance_session_events_v1%ROWTYPE; stored public.canonical_enterprise_assurance_session_events_v1%ROWTYPE;
 request_hash TEXT; assertion_hash TEXT; row_id UUID; moment TIMESTAMPTZ;
BEGIN
 IF csrf IS NULL OR key_value IS NULL THEN RAISE EXCEPTION 'Current assurance completion unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,FALSE);
 PERFORM public.canonical_enterprise_assignment_v1_fence(org);
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
 context:=public.canonical_enterprise_assurance_v1_context(org,actor,role_value,session_value,csrf,authority,'complete',key_value,body,facts_value);
 policy_value:=public.canonical_enterprise_assurance_v1_policy(org,body->'policyPin',TRUE);
 PERFORM public.canonical_enterprise_assurance_v1_bridge(org,policy_value.definition,body->'trustPin',context,mac_value);
 request_hash:=public.canonical_enterprise_assurance_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_assurance_session_events_v1 WHERE organization_id=org AND request_key=key_value;
 IF prior.id IS NOT NULL THEN
  IF prior.kind<>'evidence' OR prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value THEN RAISE EXCEPTION 'Assurance completion key already used' USING ERRCODE='40001'; END IF;
  authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
  PERFORM public.canonical_enterprise_assurance_v1_context(org,actor,role_value,session_value,csrf,authority,'complete',key_value,body,facts_value);
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_assurance_v1_event_projection(prior),'authorization','not_evaluated');
 END IF;
 SELECT * INTO challenge_value FROM public.canonical_enterprise_assurance_session_events_v1 WHERE organization_id=org AND challenge_id=(body->>'challengeId')::UUID AND revision=1;
 IF EXISTS(SELECT 1 FROM public.canonical_enterprise_assurance_session_events_v1 WHERE organization_id=org AND challenge_id=challenge_value.challenge_id AND revision=2) THEN RAISE EXCEPTION 'Assurance challenge already completed' USING ERRCODE='40001'; END IF;
 row_id:=gen_random_uuid();moment:=clock_timestamp();assertion_hash:=public.canonical_enterprise_assurance_v1_digest(body->'assertion');
 -- Store only assertion/request digests. Neither reusable assertion nor MAC is persisted.
 INSERT INTO public.canonical_enterprise_assurance_session_events_v1(organization_id,challenge_id,revision,id,previous_id,kind,actor_user_id,membership_id,actor_session_id,authority_binding,policy_revision_id,trust_revision_id,nonce,challenge_document,assertion_id,assertion_digest,facts,expires_at,request_key,request_digest,reason,recorded_at,digest)
 VALUES(org,challenge_value.challenge_id,2,row_id,challenge_value.id,'evidence',actor,challenge_value.membership_id,session_value,authority->>'binding',challenge_value.policy_revision_id,challenge_value.trust_revision_id,challenge_value.nonce,challenge_value.challenge_document,(body#>>'{assertion,payload,assertionId}')::UUID,assertion_hash,facts_value,(facts_value->>'expiresAt')::TIMESTAMPTZ,key_value,request_hash,body->>'reason',moment,
  public.canonical_enterprise_assurance_v1_digest(jsonb_build_object('organizationId',org,'id',row_id,'previous',body->'expected','requestDigest',request_hash,'assertionDigest',assertion_hash,'facts',facts_value,'recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))) RETURNING * INTO stored;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
 PERFORM public.canonical_enterprise_assurance_v1_context(org,actor,role_value,session_value,csrf,authority,'complete',key_value,body,facts_value);
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_assurance_v1_event_projection(stored),'authorization','not_evaluated');
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_use_plan(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB,context JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE upstream JSONB; result JSONB;
BEGIN
 IF (body#>'{request,review,confirmed}'='true'::JSONB AND body#>>'{request,review,contract}'='northstar.enterprise.delegation-review.v1'
  AND body#>'{request,operationReview,confirmed}'='true'::JSONB AND body#>>'{request,operationReview,contract}'='northstar.enterprise.location-review.v1') IS NOT TRUE THEN
  RAISE EXCEPTION 'Every original governance and operating confirmation remains required' USING ERRCODE='22023'; END IF;
 upstream:=public.canonical_enterprise_delegation_v1_preview(org,actor,role_value,session_value,csrf,(body->'request')-'review'-'operationReview');
 IF body#>>'{request,review,digest}' IS DISTINCT FROM upstream#>>'{review,digest}' OR body#>>'{request,operationReview,digest}' IS DISTINCT FROM upstream#>>'{operationReview,digest}' THEN
  RAISE EXCEPTION 'Current original operating review changed' USING ERRCODE='40001'; END IF;
 result:=jsonb_build_object('contract','northstar.enterprise.assurance-use-review.v1','challengeId',body->'challengeId','evidencePin',context->'evidencePin',
  'policyPin',body->'policyPin','trustPin',body->'trustPin','authorityBinding',body->>'authorityBinding','requestDigest',public.canonical_enterprise_assurance_v1_digest(body),
  'upstreamReviewDigest',upstream#>>'{review,digest}','reason',body->'reason','evidenceTier','controlled_fixture');
 RETURN result||jsonb_build_object('reviewDigest',public.canonical_enterprise_assurance_v1_digest(result));
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_use_preview(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,body JSONB,facts_value JSONB,mac_value TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; context JSONB; policy_value public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE; plan JSONB;
BEGIN
 IF csrf IS NULL THEN RAISE EXCEPTION 'Current assured review unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,FALSE);
 context:=public.canonical_enterprise_assurance_v1_context(org,actor,role_value,session_value,csrf,authority,'preview_execute',NULL,body,facts_value);
 policy_value:=public.canonical_enterprise_assurance_v1_policy(org,body->'policyPin',TRUE);
 PERFORM public.canonical_enterprise_assurance_v1_bridge(org,policy_value.definition,body->'trustPin',context,mac_value);
 plan:=public.canonical_enterprise_assurance_v1_use_plan(org,actor,role_value,session_value,csrf,body,context);
 RETURN jsonb_build_object('contract','northstar.enterprise.assurance-use-review.v1','plan',plan,'review',jsonb_build_object('contract','northstar.enterprise.assurance-use-review.v1','digest',plan->'reviewDigest','confirmed',FALSE),'authorization','not_evaluated','providerFederationDemonstrated',FALSE);
END $$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_use_projection(r public.canonical_enterprise_assurance_uses_v1)
RETURNS JSONB LANGUAGE SQL STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT jsonb_build_object('id',r.id,'digest',r.digest,'policyRevisionId',r.policy_revision_id,'trustRevisionId',r.trust_revision_id,'evidenceRevisionId',r.evidence_revision_id,
  'governanceRevisionId',r.governance_revision_id,'adapter',r.adapter_descriptor,'facts',r.facts,'recordedAt',to_char(r.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'evidenceTier','controlled_fixture','authorization','not_evaluated','notReusable',TRUE,'providerFederationDemonstrated',FALSE)
$$;
CREATE FUNCTION public.canonical_enterprise_assurance_v1_execute(org UUID,actor UUID,role_value TEXT,session_value UUID,csrf TEXT,key_value UUID,body JSONB,facts_value JSONB,mac_value TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE authority JSONB; context JSONB; policy_value public.canonical_enterprise_assurance_policy_revisions_v1%ROWTYPE; trust_value public.canonical_enterprise_assurance_trust_revisions_v1%ROWTYPE;
 prior public.canonical_enterprise_assurance_uses_v1%ROWTYPE; stored public.canonical_enterprise_assurance_uses_v1%ROWTYPE;
 plan JSONB; operation JSONB; core JSONB; request_hash TEXT; moment TIMESTAMPTZ; row_id UUID;
BEGIN
 IF csrf IS NULL OR key_value IS NULL THEN RAISE EXCEPTION 'Current assured execution unavailable' USING ERRCODE='42501'; END IF;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,FALSE);
 IF (public.canonical_enterprise_role_v1_keys(body->'review',ARRAY['contract','digest','confirmed']) AND body#>>'{review,contract}'='northstar.enterprise.assurance-use-review.v1'
  AND body#>'{review,confirmed}'='true'::JSONB AND jsonb_typeof(body#>'{review,digest}')='string' AND (body#>>'{review,digest}')~'^[0-9a-f]{64}$') IS NOT TRUE THEN
  RAISE EXCEPTION 'Explicit current assurance review required' USING ERRCODE='22023'; END IF;
 PERFORM public.canonical_enterprise_assignment_v1_fence(org);
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
 context:=public.canonical_enterprise_assurance_v1_context(org,actor,role_value,session_value,csrf,authority,'execute',key_value,body,facts_value);
 policy_value:=public.canonical_enterprise_assurance_v1_policy(org,body->'policyPin',TRUE);
 trust_value:=public.canonical_enterprise_assurance_v1_trust(org,policy_value.definition,body->'trustPin',TRUE);
 PERFORM public.canonical_enterprise_assurance_v1_bridge(org,policy_value.definition,body->'trustPin',context,mac_value);
 request_hash:=public.canonical_enterprise_assurance_v1_digest(jsonb_build_object('organizationId',org,'actorUserId',actor,'sessionId',session_value,'request',body));
 SELECT * INTO prior FROM public.canonical_enterprise_assurance_uses_v1 WHERE organization_id=org AND request_key=key_value;
 IF prior.id IS NOT NULL THEN
  IF prior.request_digest<>request_hash OR prior.actor_user_id<>actor OR prior.actor_session_id<>session_value OR prior.review_digest<>body#>>'{review,digest}' THEN RAISE EXCEPTION 'Assured execution key already used' USING ERRCODE='40001'; END IF;
  operation:=public.canonical_enterprise_delegation_v1_commit(org,actor,role_value,session_value,csrf,key_value,body->'request');
  IF operation#>>'{receipt,pin,id}' IS DISTINCT FROM prior.governance_revision_id::TEXT THEN RAISE EXCEPTION 'Assured execution provenance changed' USING ERRCODE='40001'; END IF;
  authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
  PERFORM public.canonical_enterprise_assurance_v1_context(org,actor,role_value,session_value,csrf,authority,'execute',key_value,body,facts_value);
  RETURN jsonb_build_object('replayed',TRUE,'receipt',public.canonical_enterprise_assurance_v1_use_projection(prior),'operation',operation,'operationExecuted',TRUE,'authorization','not_evaluated');
 END IF;
 PERFORM set_config('northstar.enterprise_delegation_company_id',org::TEXT,TRUE);
 IF EXISTS(SELECT 1 FROM public.canonical_enterprise_delegation_revisions_v1 WHERE organization_id=org AND request_key=key_value)
  OR EXISTS(SELECT 1 FROM public.canonical_enterprise_assignment_uses_v1 WHERE organization_id=org AND request_key=key_value)
  OR EXISTS(SELECT 1 FROM public.canonical_enterprise_location_revisions_v1 WHERE organization_id=org AND request_key=key_value) THEN
  RAISE EXCEPTION 'Assured path cannot adopt existing effect provenance' USING ERRCODE='40001'; END IF;
 core:=body-'review';plan:=public.canonical_enterprise_assurance_v1_use_plan(org,actor,role_value,session_value,csrf,core,context);
 IF body#>>'{review,digest}' IS DISTINCT FROM plan->>'reviewDigest' THEN RAISE EXCEPTION 'Current assurance operating review changed' USING ERRCODE='40001'; END IF;
 operation:=public.canonical_enterprise_delegation_v1_commit(org,actor,role_value,session_value,csrf,key_value,body->'request');
 IF operation->>'operationExecuted'<>'true' OR operation#>>'{receipt,pin,id}' IS NULL THEN RAISE EXCEPTION 'Canonical assured operation unavailable' USING ERRCODE='42501'; END IF;
 row_id:=gen_random_uuid();moment:=clock_timestamp();
 INSERT INTO public.canonical_enterprise_assurance_uses_v1(organization_id,request_key,id,actor_user_id,membership_id,actor_session_id,authority_binding,policy_revision_id,trust_revision_id,evidence_revision_id,governance_revision_id,request_digest,review_digest,assertion_digest,adapter_descriptor,facts,recorded_at,digest)
 VALUES(org,key_value,row_id,actor,(authority#>>'{subject,membershipId}')::UUID,session_value,authority->>'binding',policy_value.id,trust_value.id,(body#>>'{expectedEvidence,id}')::UUID,(operation#>>'{receipt,pin,id}')::UUID,request_hash,plan->>'reviewDigest',public.canonical_enterprise_assurance_v1_digest(body->'assertion'),public.canonical_enterprise_assurance_v1_descriptor(trust_value),facts_value,moment,
  public.canonical_enterprise_assurance_v1_digest(jsonb_build_object('organizationId',org,'id',row_id,'plan',plan,'requestDigest',request_hash,'governanceRevisionId',operation#>>'{receipt,pin,id}','recordedAt',to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))) RETURNING * INTO stored;
 authority:=public.canonical_enterprise_assurance_v1_authority(org,actor,role_value,session_value,csrf,FALSE,TRUE);
 PERFORM public.canonical_enterprise_assurance_v1_context(org,actor,role_value,session_value,csrf,authority,'execute',key_value,body,facts_value);
 RETURN jsonb_build_object('replayed',FALSE,'receipt',public.canonical_enterprise_assurance_v1_use_projection(stored),'operation',operation,'operationExecuted',TRUE,'authorization','not_evaluated');
END $$;

-- Dedicated startup verifier grants only these reviewed entry points. Helpers,
-- trust installation and all direct tables remain inaccessible to runtime.
DO $private_functions$
DECLARE function_value RECORD;
BEGIN
 FOR function_value IN SELECT p.oid::regprocedure::TEXT AS identity FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'canonical_enterprise_assurance_v1_%' LOOP
  EXECUTE 'REVOKE ALL ON FUNCTION '||function_value.identity||' FROM PUBLIC';
 END LOOP;
END $private_functions$;
