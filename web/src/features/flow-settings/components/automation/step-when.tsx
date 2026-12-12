// 對話框第三步「什麼時候送」：流程步驟 × 事件、專案事件、卡片類型
import { useState } from 'react';
import { L } from '../../../../shared/i18n';
import { Select } from '../../../../shared/ui/select';
import type { ConnForm } from './connection-form';
import { EVS, eventName, evText, usesOf } from './labels';
import type { FlowConnection, SendEvent, UsageFlow } from './types';

interface Props {
  form: ConnForm;
  conn: FlowConnection | null;
  flows: UsageFlow[];
  projectEvents: string[];
  cardTypes: string[];
  patch: (next: Partial<ConnForm>) => void;
}

const toggled = (list: string[], key: string, on: boolean) =>
  on ? [...list.filter(x => x !== key), key] : list.filter(x => x !== key);

export function StepWhen({ form: f, conn, flows, projectEvents, cardTypes, patch }: Props) {
  const [flowId, setFlowId] = useState(flows[0]?.id ?? '');
  if (f.kind === 'act') {
    const used = conn ? usesOf(conn, flows) : [];
    return (
      <>
        <p>
          {L(
            '請它做事的連線，在流程設定的步驟裡選「或交給自動」再挑這條連線；還能選「怎麼知道做完」：回成功就算，或等對方回報（N 分鐘沒回算卡住，回報的連結放到卡上）。',
            'Pick this connection in a flow step under "Or run it automatically". There you also choose how it counts as done: when it accepts, or when it reports back.',
          )}
        </p>
        {used.length ? (
          <ul className="fa-ul">
            {used.map((u, i) => (
              <li key={i} data-nt="">
                {u.full}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">{L('還沒有步驟用它。', 'No step uses it yet.')}</p>
        )}
      </>
    );
  }
  const flow = flows.find(x => x.id === flowId) ?? flows[0];
  const rows: Array<[string, string]> = [
    ...(flow?.steps ?? []).filter(s => s.kind !== 'decision').map((s): [string, string] => [s.id, s.name]),
    ['*', L('任何一步', 'Any step')],
  ];
  const same = (e: ConnForm['events'][number], step: string, ev: SendEvent) =>
    e.step === step && e.ev === ev && (step === '*' || !e.flow || e.flow === flow?.id);
  function toggleStep(step: string, ev: SendEvent, on: boolean) {
    const events = f.events.filter(e => !same(e, step, ev));
    if (on) events.push({ ...(step !== '*' && flow ? { flow: flow.id } : {}), step, ev });
    patch({ events });
  }
  const groups: Array<[string, string]> = [
    ['card', L('卡片', 'Cards')],
    ['message', L('訊息', 'Messages')],
    ['review', L('審查', 'Reviews')],
  ];
  return (
    <>
      {flow && (
        <>
          <div className="fa-3h">
            <p className="muted small">
              {L('勾哪一步、發生什麼事時送。', 'Pick the steps and events to send.')}
            </p>
            {flows.length > 1 && (
              <Select
                label={L('流程', 'Flow')}
                value={flow.id}
                options={flows.map(x => ({ value: x.id, label: x.name, keep: true }))}
                onChange={setFlowId}
              />
            )}
          </div>
          <table className="fa-evt">
            <caption className="sr-only">{L('流程事件通知', 'Workflow event notifications')}</caption>
            <thead>
              <tr>
                <th scope="col">{L('步驟', 'Step')}</th>
                {EVS.map(ev => (
                  <th key={ev} scope="col">
                    {evText(ev)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(([id, name]) => (
                <tr key={id} className={id === '*' ? 'any' : undefined}>
                  <th scope="row" data-nt="">
                    {name}
                  </th>
                  {EVS.map(ev => (
                    <td key={ev}>
                      <input
                        type="checkbox"
                        data-fev={`${id}|${ev}`}
                        checked={f.events.some(e => same(e, id, ev))}
                        aria-label={`${name} ${evText(ev)}`}
                        onChange={e => toggleStep(id, ev, e.target.checked)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {groups.map(([group, label]) => {
        const keys = projectEvents.filter(key => key.startsWith(`${group}.`));
        const rest = f.subscriptions.filter(k => !keys.includes(k));
        return (
          <fieldset key={group} className="fa-eventgroup">
            <legend>{label}</legend>
            <div className="fa-fields">
              {keys.map(k => (
                <label key={k} className="chk">
                  <input
                    type="checkbox"
                    data-fsubscription={k}
                    checked={f.subscriptions.includes(k)}
                    onChange={e => patch({ subscriptions: toggled(f.subscriptions, k, e.target.checked) })}
                  />{' '}
                  {eventName(k)}
                </label>
              ))}
              <label className="chk">
                <input
                  type="checkbox"
                  data-fgroup={group}
                  checked={keys.every(k => f.subscriptions.includes(k))}
                  onChange={e => patch({ subscriptions: [...rest, ...(e.target.checked ? keys : [])] })}
                />{' '}
                {L('全選', 'Select all')}
              </label>
            </div>
          </fieldset>
        );
      })}
      <fieldset className="fa-eventgroup">
        <legend>{L('只送這些卡類型', 'Only these card types')}</legend>
        <div className="fa-fields">
          {cardTypes.map(k => (
            <label key={k} className="chk">
              <input
                type="checkbox"
                data-fcardtype={k}
                checked={f.cardTypes.includes(k)}
                onChange={e => patch({ cardTypes: toggled(f.cardTypes, k, e.target.checked) })}
              />{' '}
              {k}
            </label>
          ))}
        </div>
        <p className="muted small">
          {L('人類紀錄要明確勾選才會送。', 'Human notes are sent only if selected.')}
        </p>
      </fieldset>
    </>
  );
}
