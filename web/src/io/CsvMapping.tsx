import { fillsFromText, type Schema } from '@ernation/shared';
import { useT } from '../i18n';

// "CSV ile birleştir" (Plan 6 Task 10): each CSV column → the property it fills, auto-matched by
// name (csvImportPlan), or "Atla". A property is filled by one column at most, so a property taken
// by another column is not offered again. Computed, automatic, relation, files and place
// properties never take text. Existing rows are never changed: the import only adds rows.

export function CsvMapping(props: {
  header: string[];
  schema: Schema;
  columns: (string | null)[];
  /** Columns no property matched when the file was read (listed under the table). */
  unmatched: string[];
  onChange(columns: (string | null)[]): void;
}) {
  const m = useT();
  const { header, schema, columns, onChange } = props;
  const choices = schema.properties.filter((p) => fillsFromText(p.type));
  return (
    <div className="csv-mapping" data-testid="csv-mapping">
      <table className="csv-mapping-table">
        <thead>
          <tr>
            <th scope="col">{m.importer.column}</th>
            <th scope="col">{m.importer.property}</th>
          </tr>
        </thead>
        <tbody>
          {header.map((name, i) => (
            <tr key={i}>
              <td className="csv-mapping-name" title={name}>
                {name || '—'}
              </td>
              <td>
                <select
                  className="text-input csv-mapping-select"
                  aria-label={`${m.importer.column}: ${name}`}
                  data-testid="csv-mapping-select"
                  value={columns[i] ?? ''}
                  onChange={(e) => onChange(columns.map((c, j) => (j === i ? e.target.value || null : c)))}
                >
                  <option value="">{m.importer.skip}</option>
                  {choices.map((p) => (
                    <option key={p.id} value={p.id} disabled={columns.some((c, j) => j !== i && c === p.id)}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {props.unmatched.length > 0 && (
        <p className="modal-text csv-mapping-note" data-testid="csv-unmatched">
          {m.importer.unmatched} {props.unmatched.join(', ')}
        </p>
      )}
      <p className="modal-text csv-mapping-note">{m.importer.appendOnly}</p>
    </div>
  );
}
