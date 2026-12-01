import {
  createTypeEnv,
  ROLLUP_FUNCTIONS,
  ROLLUP_FUNCTIONS_BY_TYPE,
  rollupResultType,
  type PropertyDef,
  type RollupConfig,
  type RollupFunction,
  type Schema,
  type TypeEnv,
} from '@ernation/shared';
import { useId, useMemo } from 'react';
import { useT } from '../i18n';
import { schemasOf, useDatabases } from './RelationSettings';

// A rollup's settings (Plan 4 Task 11, parity §2.14): one of this database's relations, a property
// of the related database (a rollup there cannot be rolled up again) and what to calculate. The
// functions follow the target's type (Task 1's ROLLUP_FUNCTIONS_BY_TYPE); a formula target offers
// the row of its result type (P4-R28: `rollupResultType` is null for a function it does not take).
// A related database the reader cannot open shows "Erişim yok" and offers nothing.

/** The functions a rollup over `target` may use, in ROLLUP_FUNCTIONS order; `env` types the target's database. */
export function rollupFunctionsFor(target: PropertyDef, env: TypeEnv): RollupFunction[] {
  if (target.type === 'rollup') return [];
  if (target.type !== 'formula') return ROLLUP_FUNCTIONS.filter((f) => ROLLUP_FUNCTIONS_BY_TYPE[target.type].includes(f));
  const t = env.propType(env.db, target);
  return ROLLUP_FUNCTIONS.filter((f) => rollupResultType(f, target, t) !== null);
}

export type RollupDraft = { relation: string | null; target: string | null; function: RollupFunction | null };

export const rollupComplete = (d: RollupDraft): d is RollupConfig => !!d.relation && !!d.target && !!d.function;

export function RollupSettings(props: { dbId: string; schema: Schema; value: RollupDraft; onChange(next: RollupDraft): void }) {
  const m = useT();
  const r = m.database.rollup;
  const id = useId();
  const { value, schema } = props;
  const relations = schema.properties.filter((p): p is Extract<PropertyDef, { type: 'relation' }> => p.type === 'relation');
  const relation = relations.find((p) => p.id === value.relation);
  const targetDb = relation?.config.target ?? null;
  const linked = useDatabases(targetDb && targetDb !== props.dbId ? [targetDb] : []);
  const targetInfo = targetDb === null ? null : targetDb === props.dbId ? { schema } : linked.get(targetDb);
  const targetSchema = targetInfo && typeof targetInfo === 'object' ? targetInfo.schema : null;
  const env = useMemo(
    () => (targetDb && targetSchema ? createTypeEnv(targetDb, schemasOf(props.dbId, schema, linked).set(targetDb, targetSchema)) : null),
    [targetDb, targetSchema, props.dbId, schema, linked],
  );
  const targets = (targetSchema?.properties ?? []).filter((p) => p.type !== 'rollup');
  const target = targets.find((p) => p.id === value.target);
  const functions = target && env ? rollupFunctionsFor(target, env) : [];

  if (relations.length === 0) {
    return (
      <p className="db-settings-note" data-testid="rollup-settings">
        {r.noRelation}
      </p>
    );
  }
  // A new target keeps the function when it still applies, else takes the first one it allows.
  const pickTarget = (to: string | null) => {
    const t = targets.find((p) => p.id === to);
    const fns = t && env ? rollupFunctionsFor(t, env) : [];
    props.onChange({ ...value, target: to, function: value.function && fns.includes(value.function) ? value.function : (fns[0] ?? null) });
  };
  return (
    <div className="db-settings" data-testid="rollup-settings">
      <label className="db-setting" htmlFor={`${id}-relation`}>
        <span className="field-label">{r.relation}</span>
        <select
          id={`${id}-relation`}
          className="text-input"
          value={value.relation ?? ''}
          onChange={(e) => props.onChange({ relation: e.currentTarget.value || null, target: null, function: null })}
        >
          <option value="">{r.choose}</option>
          {relations.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {relation && (
        <label className="db-setting" htmlFor={`${id}-target`}>
          <span className="field-label">{r.property}</span>
          {targetInfo === 'denied' ? (
            <output id={`${id}-target`} className="db-setting-value">
              {m.database.restricted}
            </output>
          ) : (
            <select id={`${id}-target`} className="text-input" value={value.target ?? ''} disabled={!targetSchema} onChange={(e) => pickTarget(e.currentTarget.value || null)}>
              <option value="">{r.choose}</option>
              {targets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
        </label>
      )}
      {target && (
        <label className="db-setting" htmlFor={`${id}-fn`}>
          <span className="field-label">{r.calculate}</span>
          <select
            id={`${id}-fn`}
            className="text-input"
            value={value.function && functions.includes(value.function) ? value.function : ''}
            onChange={(e) => props.onChange({ ...value, function: (e.currentTarget.value || null) as RollupFunction | null })}
          >
            {/* A function the target no longer takes (its type changed) shows as not chosen, never as another one (M9). */}
            {!(value.function && functions.includes(value.function)) && <option value="">{r.choose}</option>}
            {functions.map((f) => (
              <option key={f} value={f}>
                {r.functions[f]}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
