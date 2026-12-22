// A read-only description of a whole database, printed by psql as one JSON object per line: row count and content
// checksum of every table, exact state of every sequence, and the definition of every column, constraint, index, view,
// function and trigger. The same SQL runs on Production (inside the snapshot pg_dump uses) and on a restored copy.

/** Settings that decide how values are written as text; both sides must use the same ones. */
export const SESSION_SQL = `SET TimeZone='UTC'; SET DateStyle='ISO, YMD'; SET IntervalStyle='postgres'; SET extra_float_digits=3; SET bytea_output='hex'; SET lock_timeout='15s'; SET search_path=pg_catalog;`;

const IN_PUBLIC = `JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'`;
export const INVENTORY_SQL = `
SELECT json_build_object('k','meta','name','server','v',json_build_object('version',current_setting('server_version'),'encoding',current_setting('server_encoding'),'sizeBytes',pg_database_size(current_database())));
SELECT json_build_object('k','schema','name',nspname,'v',true) FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' ORDER BY nspname;
SELECT json_build_object('k','extension','name',extname,'v',extversion) FROM pg_extension ORDER BY extname;
SELECT json_build_object('k','columns','name',c.relname,'v',md5(string_agg(concat_ws(' ',a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid)),',' ORDER BY a.attnum)))
  FROM pg_class c ${IN_PUBLIC} JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE c.relkind IN ('r','p','v','m') GROUP BY c.relname ORDER BY c.relname;
SELECT json_build_object('k','constraint','name',c.relname||'.'||k.conname,'v',pg_get_constraintdef(k.oid)||CASE WHEN k.convalidated THEN '' ELSE ' (not validated)' END) FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid ${IN_PUBLIC} ORDER BY c.relname,k.conname;
SELECT json_build_object('k','index','name',indexname,'v',indexdef) FROM pg_indexes WHERE schemaname='public' ORDER BY indexname;
SELECT json_build_object('k','view','name',c.relname,'v',md5(pg_get_viewdef(c.oid))) FROM pg_class c ${IN_PUBLIC} WHERE c.relkind IN ('v','m') ORDER BY c.relname;
SELECT json_build_object('k','function','name',p.oid::regprocedure::text,'v',md5(pg_get_functiondef(p.oid))) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind<>'a' ORDER BY p.proname;
SELECT json_build_object('k','trigger','name',c.relname||'.'||t.tgname,'v',pg_get_triggerdef(t.oid)||' '||t.tgenabled::text) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid ${IN_PUBLIC} WHERE NOT t.tgisinternal ORDER BY c.relname,t.tgname;
SELECT format('SELECT json_build_object(''k'',''sequence'',''name'',%L,''v'',last_value::text||''/''||is_called) FROM public.%I',c.relname,c.relname) FROM pg_class c ${IN_PUBLIC} WHERE c.relkind='S' ORDER BY c.relname \\gexec
SELECT format('SELECT json_build_object(''k'',''table'',''name'',%L,''v'',json_build_object(''rows'',count(*),''md5'',coalesce(md5(string_agg(h,'''' ORDER BY h COLLATE "C")),''''))) FROM (SELECT md5(convert_to(_fa_row::text,''UTF8'')) AS h FROM public.%I _fa_row) x',c.relname,c.relname) FROM pg_class c ${IN_PUBLIC} WHERE c.relkind='r' ORDER BY c.relname \\gexec
SELECT CASE WHEN to_regclass('public.schema_migrations') IS NULL THEN 'SELECT 1 WHERE false' ELSE 'SELECT json_build_object(''k'',''migration'',''name'',name,''v'',true) FROM public.schema_migrations ORDER BY name' END \\gexec
`;

/** Lines from psql to { kind: { name: value } }. */
export function parseInventory(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const { k, name, v } = JSON.parse(line);
    (out[k] ??= {})[name] = v;
  }
  if (!out.meta?.server || !out.table) throw new Error('The database inventory is incomplete');
  return out;
}

/** Every difference between two inventories, in words. Server version and size on disk may differ. */
export function compareInventory(want, got) {
  const errors = [];
  for (const kind of new Set([...Object.keys(want), ...Object.keys(got)])) {
    if (kind === 'meta') continue;
    const a = want[kind] ?? {}, b = got[kind] ?? {};
    for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(name in b)) errors.push(`${kind} ${name}: missing`);
      else if (!(name in a)) errors.push(`${kind} ${name}: not in the backup`);
      else if (kind === 'table' && a[name].rows !== b[name].rows) errors.push(`table ${name}: ${b[name].rows} rows, backup has ${a[name].rows}`);
      else if (JSON.stringify(a[name]) !== JSON.stringify(b[name])) errors.push(`${kind} ${name}: content differs`);
    }
  }
  return errors;
}

export const countInventory = (inv) => ({
  tables: Object.keys(inv.table).length,
  rows: Object.values(inv.table).reduce((s, t) => s + Number(t.rows), 0),
  ...Object.fromEntries(['sequence', 'index', 'constraint', 'view', 'function', 'trigger', 'migration'].map((k) => [k + (k === 'index' ? 'es' : 's'), Object.keys(inv[k] ?? {}).length])),
});
