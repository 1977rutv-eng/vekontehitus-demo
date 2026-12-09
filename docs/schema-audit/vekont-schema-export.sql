-- PostgreSQL 17. Единственная операция — SELECT из системных каталогов.
-- Первый прогон оставляет approved пустым. Версия 20261204214121 — контекст,
-- не фильтр: результат описывает текущие каталоги, а не состояние на дату миграции.
WITH RECURSIVE
settings AS (
  SELECT ARRAY['public','vekont_private']::text[] AS app_schemas,
         ARRAY['anon','authenticated','service_role','authenticator','postgres',
               'supabase_admin','supabase_auth_admin','supabase_storage_admin',
               'vekont_history_reader']::text[] AS known_roles,
         false AS show_review_fingerprints,
         ''::text AS after_kind, ''::text AS after_identity, 100::integer AS page_size
),
approved(kind, identity, definition_sha256) AS (
  -- После проверки исходного SQL замените пустой SELECT строками VALUES.
  -- Формат: VALUES ('routine', 'public.example(uuid)', '<отпечаток из инвентаря>')
  -- Добавляйте только определения, проверенные целиком. Отпечаток сам по себе
  -- не подтверждает, что определение пригодно для передачи.
  SELECT NULL::text, NULL::text, NULL::text WHERE false
),
ns AS (
  SELECT n.*, n.nspname::text AS name
  FROM pg_catalog.pg_namespace n CROSS JOIN settings s
  WHERE n.nspname::text = ANY(s.app_schemas) OR n.nspname = 'storage'
),
app_ns AS (
  SELECT n.* FROM ns n CROSS JOIN settings s
  WHERE n.name = ANY(s.app_schemas)
),
rel AS (
  SELECT c.*, n.name AS schema_name, pg_catalog.format('%I.%I', n.name, c.relname) AS ident
  FROM pg_catalog.pg_class c JOIN ns n ON n.oid = c.relnamespace
  CROSS JOIN settings s
  WHERE c.relkind IN ('r','p','v','m','S','f')
    AND (n.name = ANY(s.app_schemas)
         OR (n.name = 'storage' AND (
           c.relname IN ('objects','buckets')
           OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid)
         )))
),
cols AS (
  SELECT a.*, r.ident,
         r.ident || '.' || pg_catalog.quote_ident(a.attname) AS col_ident,
         d.adbin, d.adrelid,
         pg_catalog.format_type(a.atttypid, a.atttypmod) AS type_sql
  FROM rel r JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
  WHERE r.relkind <> 'S' AND a.attnum > 0 AND NOT a.attisdropped
),
routines AS (
  SELECT p.*, n.name AS schema_name,
         pg_catalog.format('%I.%I(%s)', n.name, p.proname,
                          pg_catalog.pg_get_function_identity_arguments(p.oid)) AS ident
  FROM pg_catalog.pg_proc p JOIN app_ns n ON n.oid = p.pronamespace
  WHERE p.prokind IN ('f','p','w')
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_proc'::regclass
        AND d.objid = p.oid AND d.deptype = 'e'
    )
),
types AS (
  SELECT t.*, pg_catalog.format('%I.%I', n.name, t.typname) AS ident
  FROM pg_catalog.pg_type t JOIN app_ns n ON n.oid = t.typnamespace
  LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid
  WHERE (t.typtype IN ('d','e','r','m') OR (t.typtype = 'c' AND c.relkind = 'c')
         OR (t.typtype = 'b' AND (t.typelem = 0 OR t.typsubscript = 0)))
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_type'::regclass
        AND d.objid = t.oid AND d.deptype = 'e'
    )
),
policies AS (
  SELECT p.*, r.ident AS relation_name,
         r.ident || ':' || pg_catalog.quote_ident(p.polname) AS ident
  FROM pg_catalog.pg_policy p JOIN rel r ON r.oid = p.polrelid
),
triggers AS (
  SELECT t.*, pg_catalog.format('%I.%I', n.nspname, c.relname) AS relation_name
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE NOT t.tgisinternal AND (
    EXISTS (SELECT 1 FROM rel r WHERE r.oid = t.tgrelid)
    OR (n.nspname IN ('auth','storage')
        AND EXISTS (SELECT 1 FROM routines p WHERE p.oid = t.tgfoid))
  )
),
default_acl AS (
  SELECT d.*, COALESCE(n.nspname::text,'<global>') AS scope
  FROM pg_catalog.pg_default_acl d
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
  WHERE d.defaclnamespace = 0 OR EXISTS (SELECT 1 FROM ns WHERE oid = d.defaclnamespace)
),
acl_sources(kind, identity, owner_oid, explicit_acl, fallback_acl) AS (
  SELECT 'schema', n.name, n.nspowner, n.nspacl,
         pg_catalog.acldefault('n',n.nspowner) FROM ns n
  UNION ALL
  SELECT 'relation', r.ident, r.relowner, r.relacl,
         pg_catalog.acldefault(CASE WHEN r.relkind='S' THEN 's' ELSE 'r' END::"char",r.relowner)
  FROM rel r
  UNION ALL
  SELECT 'column', c.col_ident, r.relowner, c.attacl, NULL::aclitem[]
  FROM cols c JOIN rel r ON r.oid = c.attrelid
  UNION ALL
  SELECT 'routine', p.ident, p.proowner, p.proacl, pg_catalog.acldefault('f',p.proowner)
  FROM routines p
  UNION ALL
  SELECT 'type', t.ident, t.typowner, t.typacl, pg_catalog.acldefault('T',t.typowner)
  FROM types t
  UNION ALL
  SELECT 'default_acl', d.scope || ':' || d.defaclrole || ':' || d.defaclobjtype::text,
         d.defaclrole, d.defaclacl, NULL::aclitem[]
  FROM default_acl d
),
grants AS (
  SELECT a.kind, a.identity, a.explicit_acl IS NOT NULL AS explicit,
         g.grantor, g.grantee, g.privilege_type, g.is_grantable
  FROM acl_sources a
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(a.explicit_acl,a.fallback_acl)) g
),
role_seeds(oid) AS (
  SELECT owner_oid FROM acl_sources WHERE kind <> 'default_acl'
  UNION SELECT grantor FROM grants WHERE kind <> 'default_acl'
  UNION SELECT grantee FROM grants WHERE kind <> 'default_acl'
  UNION SELECT pg_catalog.unnest(polroles) FROM policies
  UNION SELECT r.oid FROM pg_catalog.pg_roles r CROSS JOIN settings s
        WHERE r.rolname::text = ANY(s.known_roles)
),
role_ids(oid) AS (
  SELECT oid FROM role_seeds
  UNION
  SELECT m.roleid FROM pg_catalog.pg_auth_members m JOIN role_ids r ON r.oid=m.member
),
role_labels AS (
  SELECT 0::oid AS oid,'PUBLIC'::text AS label
  UNION ALL
  SELECT r.oid,
         CASE WHEN r.rolname::text = ANY(s.known_roles) THEN r.rolname::text
              ELSE 'role#' || r.oid END
  FROM pg_catalog.pg_roles r JOIN role_ids ids ON ids.oid=r.oid CROSS JOIN settings s
),
objects(kind, identity, metadata, definition) AS (
  SELECT 'schema', n.name, pg_catalog.jsonb_build_object('owner',l.label), NULL::text
  FROM ns n JOIN role_labels l ON l.oid=n.nspowner

  UNION ALL
  SELECT 'relation', r.ident,
    pg_catalog.jsonb_build_object('kind',r.relkind,'persistence',r.relpersistence,
      'owner',l.label,'rls',r.relrowsecurity,'force_rls',r.relforcerowsecurity,
      'replica_identity',r.relreplident,'partition',r.relispartition,
      'access_method',am.amname,'view_populated',CASE WHEN r.relkind='m' THEN r.relispopulated END,
      'parents',(SELECT pg_catalog.jsonb_agg(
          i.inhparent::regclass::text ORDER BY i.inhseqno)
        FROM pg_catalog.pg_inherits i WHERE i.inhrelid=r.oid)),
    CASE WHEN r.relkind IN ('v','m') THEN pg_catalog.pg_get_viewdef(r.oid,false)
         WHEN r.relkind IN ('p','r') THEN
           (SELECT pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
               'partition_key',pg_catalog.pg_get_partkeydef(r.oid),
               'partition_bound',pg_catalog.pg_get_expr(r.relpartbound,r.oid,false),
               'options',r.reloptions))::text
            WHERE r.relkind='p' OR r.relispartition OR r.reloptions IS NOT NULL)
    END
  FROM rel r JOIN role_labels l ON l.oid=r.relowner
  LEFT JOIN pg_catalog.pg_am am ON am.oid=r.relam

  UNION ALL
  SELECT 'column', c.col_ident,
    pg_catalog.jsonb_build_object('relation',c.ident,'position',c.attnum,'name',c.attname,
      'type',c.type_sql,'not_null',c.attnotnull,'identity',c.attidentity,
      'generated',c.attgenerated,'local',c.attislocal,'inheritance_count',c.attinhcount,
      'collation',CASE WHEN co.oid IS NOT NULL THEN pg_catalog.format('%I.%I',n.nspname,co.collname) END),
    pg_catalog.pg_get_expr(c.adbin,c.adrelid,false)
  FROM cols c LEFT JOIN pg_catalog.pg_collation co ON co.oid=c.attcollation
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid=co.collnamespace

  UNION ALL
  SELECT 'constraint', COALESCE(r.ident,t.ident) || ':' || pg_catalog.quote_ident(c.conname),
    pg_catalog.jsonb_build_object('object',COALESCE(r.ident,t.ident),'type',c.contype,
      'deferrable',c.condeferrable,'initially_deferred',c.condeferred,'validated',c.convalidated,
      'local',c.conislocal,'inheritance_count',c.coninhcount,
      'referenced_relation',CASE WHEN c.confrelid<>0 THEN c.confrelid::regclass::text END),
    pg_catalog.pg_get_constraintdef(c.oid,false)
  FROM pg_catalog.pg_constraint c
  LEFT JOIN rel r ON r.oid=c.conrelid LEFT JOIN types t ON t.oid=c.contypid
  WHERE r.oid IS NOT NULL OR t.oid IS NOT NULL

  UNION ALL
  SELECT 'index', pg_catalog.format('%I.%I',r.schema_name,c.relname),
    pg_catalog.jsonb_build_object('relation',r.ident,'unique',i.indisunique,
      'primary',i.indisprimary,'valid',i.indisvalid,'ready',i.indisready,
      'clustered',i.indisclustered,'replica_identity',i.indisreplident),
    pg_catalog.pg_get_indexdef(i.indexrelid,0,false)
  FROM pg_catalog.pg_index i JOIN rel r ON r.oid=i.indrelid
  JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid

  UNION ALL
  SELECT 'sequence', r.ident,
    pg_catalog.jsonb_build_object('type',s.seqtypid::regtype::text,'start',s.seqstart,
      'increment',s.seqincrement,'min',s.seqmin,'max',s.seqmax,'cache',s.seqcache,'cycle',s.seqcycle,
      'owned_by', (SELECT pg_catalog.jsonb_agg(
         pg_catalog.jsonb_build_object('relation',d.refobjid::regclass::text,'column',a.attname,
                                      'dependency_type',d.deptype) ORDER BY d.refobjid,d.refobjsubid)
       FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_attribute a
         ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid
       WHERE d.classid='pg_catalog.pg_class'::regclass AND d.objid=r.oid
         AND d.refclassid='pg_catalog.pg_class'::regclass AND d.deptype IN ('a','i'))),
    NULL::text
  FROM rel r JOIN pg_catalog.pg_sequence s ON s.seqrelid=r.oid

  UNION ALL
  SELECT 'type', t.ident,
    pg_catalog.jsonb_build_object('kind',t.typtype,'owner',l.label,'not_null',t.typnotnull,
      'base_type',CASE WHEN t.typbasetype<>0 THEN pg_catalog.format_type(t.typbasetype,t.typtypmod) END,
      'composite_columns', (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'name',a.attname,'type',pg_catalog.format_type(a.atttypid,a.atttypmod),
        'collation',CASE WHEN a.attcollation<>0 THEN a.attcollation::regcollation::text END)
        ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
        WHERE a.attrelid=t.typrelid AND a.attnum>0 AND NOT a.attisdropped),
      'range_subtype',rr.rngsubtype::regtype::text,
      'range_multirange',rr.rngmultitypid::regtype::text,
      'range_collation',CASE WHEN rr.rngcollation<>0 THEN rr.rngcollation::regcollation::text END,
      'range_operator_class',CASE WHEN oc.oid IS NOT NULL THEN pg_catalog.format('%I.%I',onsp.nspname,oc.opcname) END,
      'range_canonical',CASE WHEN rr.rngcanonical<>0 THEN rr.rngcanonical::regprocedure::text END,
      'range_subtype_diff',CASE WHEN rr.rngsubdiff<>0 THEN rr.rngsubdiff::regprocedure::text END),
    CASE WHEN t.typtype='e' THEN (SELECT pg_catalog.jsonb_agg(e.enumlabel ORDER BY e.enumsortorder)::text
             FROM pg_catalog.pg_enum e WHERE e.enumtypid=t.oid)
         WHEN t.typdefaultbin IS NOT NULL THEN pg_catalog.pg_get_expr(t.typdefaultbin,0,false)
         ELSE t.typdefault END
  FROM types t JOIN role_labels l ON l.oid=t.typowner
  LEFT JOIN pg_catalog.pg_range rr ON rr.rngtypid=t.oid
  LEFT JOIN pg_catalog.pg_opclass oc ON oc.oid=rr.rngsubopc
  LEFT JOIN pg_catalog.pg_namespace onsp ON onsp.oid=oc.opcnamespace

  UNION ALL
  SELECT 'routine', p.ident,
    pg_catalog.jsonb_build_object('kind',p.prokind,'owner',l.label,'language',lg.lanname,
      'security_definer',p.prosecdef,'volatility',p.provolatile,'strict',p.proisstrict,
      'leakproof',p.proleakproof,'return_type',p.prorettype::regtype::text),
    pg_catalog.pg_get_functiondef(p.oid)
  FROM routines p JOIN role_labels l ON l.oid=p.proowner
  JOIN pg_catalog.pg_language lg ON lg.oid=p.prolang

  UNION ALL
  SELECT 'trigger', t.relation_name || ':' || pg_catalog.quote_ident(t.tgname),
    pg_catalog.jsonb_build_object('relation',t.relation_name,'enabled',t.tgenabled,
                                  'function',t.tgfoid::regprocedure::text),
    pg_catalog.pg_get_triggerdef(t.oid,false)
  FROM triggers t

  UNION ALL
  SELECT 'policy', p.ident,
    pg_catalog.jsonb_build_object('relation',p.relation_name,
      'command',CASE p.polcmd WHEN '*' THEN 'ALL' WHEN 'r' THEN 'SELECT'
                WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' END,
      'permissive',p.polpermissive,
      'roles',(SELECT pg_catalog.jsonb_agg(l.label ORDER BY l.label)
               FROM role_labels l WHERE l.oid=ANY(p.polroles))),
    (SELECT pg_catalog.jsonb_build_object('using',pg_catalog.pg_get_expr(p.polqual,p.polrelid,false),
                  'with_check',pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid,false))::text
     WHERE p.polqual IS NOT NULL OR p.polwithcheck IS NOT NULL)
  FROM policies p

  UNION ALL
  SELECT 'role', l.label, pg_catalog.jsonb_build_object(
      'login',r.rolcanlogin,'inherit',r.rolinherit,'bypass_rls',r.rolbypassrls,
      'superuser',r.rolsuper,'create_role',r.rolcreaterole,'create_db',r.rolcreatedb,
      'replication',r.rolreplication,'connection_limit',r.rolconnlimit),
    CASE WHEN l.label<>r.rolname::text THEN pg_catalog.quote_ident(r.rolname) END
  FROM role_labels l JOIN pg_catalog.pg_roles r ON r.oid=l.oid

  UNION ALL
  SELECT 'membership', member.label || ':' || parent.label || ':' || m.grantor,
    pg_catalog.jsonb_build_object('member',member.label,'role',parent.label,
      'grantor',COALESCE(grantor.label,'role#'||m.grantor),
      'admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option),
    NULL::text
  FROM pg_catalog.pg_auth_members m JOIN role_labels member ON member.oid=m.member
  JOIN role_labels parent ON parent.oid=m.roleid LEFT JOIN role_labels grantor ON grantor.oid=m.grantor

  UNION ALL
  SELECT 'acl', a.kind || ':' || a.identity,
    pg_catalog.jsonb_build_object('kind',a.kind,'object',a.identity,
      'owner',owner.label,'explicit',a.explicit_acl IS NOT NULL,
      'grants',COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
         'grantor',COALESCE(grantor.label,'role#'||g.grantor),
         'grantee',COALESCE(grantee.label,'role#'||g.grantee),
         'privilege',g.privilege_type,'grant_option',g.is_grantable)
         ORDER BY g.grantee,g.grantor,g.privilege_type)
       FROM grants g LEFT JOIN role_labels grantor ON grantor.oid=g.grantor
       LEFT JOIN role_labels grantee ON grantee.oid=g.grantee
       WHERE g.kind=a.kind AND g.identity=a.identity),'[]'::jsonb)),
    NULL::text
  FROM acl_sources a JOIN role_labels owner ON owner.oid=a.owner_oid

  UNION ALL
  SELECT 'extension',e.extname::text,
    pg_catalog.jsonb_build_object('version',e.extversion,'schema',n.nspname,'relocatable',e.extrelocatable),
    NULL::text
  FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace
),
fingerprinted AS (
  SELECT o.*, CASE WHEN definition IS NOT NULL THEN
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(definition,'UTF8')),'hex')
    END AS definition_sha256
  FROM objects o
)
SELECT f.kind,f.identity,f.metadata,
       CASE WHEN s.show_review_fingerprints OR a.identity IS NOT NULL THEN f.definition_sha256 END AS definition_sha256,
       CASE WHEN f.definition IS NULL THEN 'metadata_only'
            WHEN a.identity IS NOT NULL THEN 'approved' ELSE 'withheld' END AS definition_status,
       CASE WHEN a.identity IS NOT NULL THEN f.definition END AS definition
FROM fingerprinted f CROSS JOIN settings s
LEFT JOIN (SELECT DISTINCT kind,identity,definition_sha256 FROM approved) a
  ON a.kind=f.kind AND a.identity=f.identity AND a.definition_sha256=f.definition_sha256
WHERE (f.kind COLLATE "C",f.identity COLLATE "C") > (s.after_kind COLLATE "C",s.after_identity COLLATE "C")
ORDER BY f.kind COLLATE "C",f.identity COLLATE "C"
LIMIT (SELECT greatest(1,least(page_size,100)) FROM settings);
