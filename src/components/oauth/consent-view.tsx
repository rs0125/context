'use client';

import { useState, type FormEvent } from 'react';
import { Icon } from '@/components/console/icons';
import { Brand, Notice, Spinner } from '@/components/console/ui';

export type ConsentDetails = {
  clientName: string;
  clientOrigin: string;
  redirectOrigin: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
};

const permissionLabels: Record<string, string> = {
  'knowledge:read': 'Company guides',
  'warehouses:read': 'Warehouse listings',
  'crm:read': 'CRM records',
  'analytics:read': 'Website and Ads analytics (Analyst access)',
  'cms:read': 'Website CMS pages and schemas (Analyst or Admin access)',
  'calls.performance:read': 'Caller assignment performance (Analyst or Admin access)',
  'reviews:read': 'Warehouse review pipeline reports (Analyst or Admin access)',
  'gis:write': 'Create and undo own GIS points',
  'mail:drafts': 'Create and read own email drafts',
  'crm.rfq:write': 'Create, edit and undo own agent RFQs',
  'crm.notes:write': 'Add deal notes and edit or undo own agent notes',
  'cms:write': 'Prepare and save website content drafts',
};

export function ConsentView({ details, loading, error, onRetry, onConnect, onCancel }: {
  details: ConsentDetails | null; loading: boolean; error: string; onRetry: () => void;
  onConnect: (key: string) => Promise<void>; onCancel: () => Promise<void>;
}) {
  const [key, setKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [formError, setFormError] = useState('');
  const requestsWrites = details?.scopes.some(scope => scope === 'gis:write' || scope === 'mail:drafts' || scope === 'crm.rfq:write' || scope === 'crm.notes:write' || scope === 'cms:write') === true;
  const actionBoundary = [
    ...(details?.scopes.includes('gis:write') ? ['Create and undo your own eligible GIS points.'] : []),
    ...(details?.scopes.includes('mail:drafts') ? ['Create and read drafts in your connected work mailbox. This does not send email or read your inbox.'] : []),
    ...(details?.scopes.includes('crm.rfq:write') ? ['Create RFQs and edit or undo eligible RFQs this agent created for you. This does not grant changes to other deals or deal notes.'] : []),
    ...(details?.scopes.includes('crm.notes:write') ? ['Add notes to deals you currently have access to. Edit or undo only notes this agent created for you; existing notes by others cannot be changed.'] : []),
    ...(details?.scopes.includes('cms:write') ? ['Validate content and save website drafts. Edits require review of the changes and confirmation. Final approval stays in the CMS; these tools cannot publish content or start a website build.'] : []),
  ].join(' ');

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!details || !key || submitting || cancelling) return;
    const submittedKey = key;
    setSubmitting(true); setFormError(''); setKey('');
    try { await onConnect(submittedKey); }
    catch (cause) { setFormError(cause instanceof Error ? cause.message : 'The connection could not be authorized. Please try again.'); }
    finally { setKey(''); setSubmitting(false); }
  }

  async function cancel() {
    setKey(''); setCancelling(true); setFormError('');
    try { await onCancel(); }
    catch (cause) { setFormError(cause instanceof Error ? cause.message : 'The request could not be cancelled. Close this page to leave without connecting.'); }
    finally { setCancelling(false); }
  }

  return <div className="consent-shell">
    <header className="consent-header"><Brand /><span className="header-classification">Connection request</span></header>
    <main className="consent-main" id="main-content">
      <section className="consent-card" aria-labelledby="consent-heading">
        <div className="consent-card-header"><p className="eyebrow"><Icon name="key" size={15} />Review access</p><h1 id="consent-heading">{details ? `${details.clientName} wants ${requestsWrites ? 'access to Wareongo' : 'to read Wareongo context'}` : 'Connect to Wareongo'}</h1></div>
        {loading ? <div className="consent-state"><Spinner label="Checking the connection request…" /></div> : error || !details ? <div className="consent-state"><Notice>{error || 'This connection request is unavailable.'}</Notice><p>Start from your AI tool’s connector settings if this link has expired.</p><button className="button button-secondary" onClick={onRetry}><Icon name="refresh" size={16} />Check again</button></div> : <>
          <div className="consent-application"><dl><div><dt>Application website</dt><dd>{details.clientOrigin}</dd></div><div><dt>Return address</dt><dd>{details.redirectOrigin}</dd></div></dl>
            <details className="consent-details"><summary>Connection details</summary><dl><div><dt>Full return URL</dt><dd>{details.redirectUri}</dd></div><div><dt>Wareongo server</dt><dd>{details.resource}</dd></div></dl><p className="consent-client-note">The application supplies its name; Wareongo has not verified it. Check that you trust the website and return address.</p></details>
          </div>
          <div className="consent-permissions"><h2>{requestsWrites ? 'Requested permissions' : 'Can read'}</h2><ul>{details.scopes.map(scope => <li key={scope}><span><Icon name="check" size={15} /></span><div><strong>{permissionLabels[scope] ?? scope}</strong></div></li>)}</ul><p className="consent-boundary">{requestsWrites ? `${actionBoundary} Requires your key's explicit grants and current employee access. Only the listed actions are granted.` : 'Only the data your API key allows. Nothing can be changed.'}</p></div>
          <form className="consent-form" method="post" action="/api/oauth/authorize" onSubmit={event => void connect(event)}>
            <label htmlFor="employee-api-key">Employee API key</label><input id="employee-api-key" name="apiKey" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} value={key} maxLength={128} onChange={event => setKey(event.target.value)} disabled={submitting || cancelling} required aria-describedby="employee-key-help" />
            <p id="employee-key-help">{requestsWrites ? 'Use an employee key explicitly granted the requested actions. Keys created on the Connect Claude page grant reads only.' : 'Copy your employee API key from the Connect Claude page and paste it here.'}</p>
            {formError && <Notice>{formError}</Notice>}
            <div className="consent-actions"><button className="button button-secondary" type="button" disabled={submitting || cancelling} aria-label={cancelling ? 'Cancelling…' : undefined} onClick={() => void cancel()}>{cancelling ? <Spinner label="Cancelling…" /> : 'Cancel'}</button><button className="button button-primary" type="submit" disabled={!key || submitting || cancelling} aria-label={submitting ? 'Connecting…' : undefined}>{submitting ? <Spinner label="Connecting…" /> : <>Connect<Icon name="arrow" size={17} /></>}</button></div>
            <p className="consent-key-note">Your key is submitted only to Wareongo Context and is not saved in this browser.</p>
          </form>
        </>}
      </section>
    </main>
    <footer className="consent-footer">Wareongo Context <span aria-hidden="true">/</span> {requestsWrites ? 'Employee-scoped access for AI tools' : 'Read-only access for AI tools'}</footer>
  </div>;
}
