"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useAuth } from "../../src/features/auth/AuthProvider";
import type { Invoice, InvoiceProject } from "../../src/features/projects/invoice.types";
import { apiRequest } from "../../src/lib/api";

export function ProjectInvoices() {
  const { configured, session } = useAuth();
  const token = session?.access_token;
  const [projects, setProjects] = useState<InvoiceProject[]>([]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);
  const [issuing, setIssuing] = useState("");
  const [confirmProject, setConfirmProject] = useState("");
  const [listError, setListError] = useState("");
  const [issueError, setIssueError] = useState("");

  useEffect(() => {
    if (configured && !token) return;
    const controller = new AbortController();
    const headers = token ? { authorization: `Bearer ${token}` } : undefined;
    void apiRequest<{ data: InvoiceProject[] }>(`/api/invoices?q=${encodeURIComponent(query)}`, { headers, signal: controller.signal }).then(
      (response) => { if (!controller.signal.aborted) { setProjects(response.data); setLoading(false); } },
      (error: unknown) => { if (!controller.signal.aborted) { setListError(error instanceof Error ? error.message : "Invoices could not be loaded."); setLoading(false); } },
    );
    return () => controller.abort();
  }, [configured, query, token]);

  function searchProjects(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = search.trim();
    if (next === query) return;
    setConfirmProject("");
    setIssueError("");
    setLoading(true);
    setListError("");
    setQuery(next);
  }

  async function issue(projectCode: string) {
    setIssuing(projectCode);
    setIssueError("");
    try {
      const { data } = await apiRequest<{ data: Invoice }>("/api/invoices", {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
        body: JSON.stringify({ projectCode }),
      });
      setProjects((current) => current.map((project) => project.project_code === projectCode ? { ...project, status: "INVOICED", invoice: data } : project));
      setSelectedInvoice(data);
      setConfirmProject("");
    } catch (error) {
      setIssueError(error instanceof Error ? error.message : "The invoice could not be created.");
    } finally {
      setIssuing("");
    }
  }

  return <div className="project-center-page">
    <section className="panel invoice-workspace-controls">
      <div className="panel-head"><div><h1 className="panel-title">Invoicing</h1><p className="panel-note">Create a project invoice after submitting respondent IDs.</p></div></div>
      <form className="table-footer invoice-search" onSubmit={searchProjects}>
        <div className="field"><label htmlFor="invoice-project-search">Project or client</label><input id="invoice-project-search" className="control" value={search} onChange={(event) => setSearch(event.target.value)} maxLength={100} /></div>
        <button className="button ghost" disabled={Boolean(issuing)} type="submit">Search</button>
      </form>
      {listError ? <p className="form-error" role="alert">{listError}</p> : null}
      {issueError ? <p className="form-error" role="alert">{issueError}</p> : null}
      <div className="table-wrap">
        <table className="data-table invoice-table"><thead><tr><th>Project ID</th><th>Project name</th><th>Client</th><th>Invoice</th><th>Action</th></tr></thead>
          <tbody>
            {loading || listError || projects.length === 0 ? <tr><td colSpan={5}>{loading ? "Loading projects…" : listError ? "Projects unavailable" : "No matching projects ready for invoicing."}</td></tr> : projects.map((project) => <tr key={project.project_code}>
              <td>{project.project_code}</td><td>{project.project_name}</td><td>{project.client_name}</td><td>{project.invoice?.number ?? "Ready"}</td>
              <td>{project.invoice ? <button className="button small ghost" type="button" onClick={() => setSelectedInvoice(project.invoice)}>View invoice</button>
                : confirmProject === project.project_code ? <div className="row-actions"><button className="button small primary" type="button" disabled={Boolean(issuing)} onClick={() => void issue(project.project_code)}>{issuing ? "Creating…" : "Confirm and create"}</button><button className="button small ghost" type="button" disabled={Boolean(issuing)} onClick={() => { setConfirmProject(""); setIssueError(""); }}>Cancel</button></div>
                  : <button className="button small ghost" type="button" disabled={Boolean(issuing)} onClick={() => { setConfirmProject(project.project_code); setIssueError(""); }}>Create invoice</button>}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </section>
    {selectedInvoice ? <InvoiceDocument invoice={selectedInvoice} /> : null}
  </div>;
}

function InvoiceDocument({ invoice }: { invoice: Invoice }) {
  const money = new Intl.NumberFormat("en", { style: "currency", currency: invoice.currency, currencyDisplay: "code", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return <section className="panel invoice-document" aria-label={`Invoice ${invoice.number}`}>
    <div className="panel-head">
      <div><h2 className="panel-title">{invoice.number}</h2><p className="panel-note">Issued {new Date(invoice.issuedAt).toLocaleDateString()}</p></div>
      <button className="button primary invoice-print-button" type="button" onClick={() => window.print()}>Print or save PDF</button>
    </div>
    <dl className="invoice-addresses">
      <div><dt>From</dt><dd>{invoice.workspaceName}</dd></div>
      <div><dt>Bill to</dt><dd>{invoice.clientName}</dd>{invoice.clientAddress ? <dd>{invoice.clientAddress}</dd> : null}{invoice.clientEmail ? <dd>{invoice.clientEmail}</dd> : null}</div>
      <div><dt>Project</dt><dd>{invoice.projectCode} · {invoice.projectName}</dd>{invoice.clientPo ? <dd>Client PO {invoice.clientPo}</dd> : null}</div>
    </dl>
    <div className="table-wrap">
      <table className="data-table invoice-table">
        <thead><tr><th>Description</th><th>Quantity</th><th>Unit price</th><th>Amount</th></tr></thead>
        <tbody>{invoice.lines.map((line) => <tr key={line.rate}><td>Billable survey completes</td><td>{line.quantity.toLocaleString()}</td><td>{money.format(line.rate)}</td><td>{money.format(line.amount)}</td></tr>)}</tbody>
        <tfoot><tr><th colSpan={3} scope="row">Total</th><td><strong>{money.format(invoice.total)}</strong></td></tr></tfoot>
      </table>
    </div>
    <dl className="invoice-addresses" aria-label="Fieldwork metrics">
      <div><dt>Live starts</dt><dd>{invoice.liveStarts.toLocaleString()}</dd></div>
      <div><dt>Reached survey</dt><dd>{invoice.reached.toLocaleString()}</dd></div>
      <div><dt>Gross completes</dt><dd>{invoice.grossCompletes.toLocaleString()}</dd></div>
      <div><dt>Valid completes</dt><dd>{invoice.validCompletes.toLocaleString()}</dd></div>
      <div><dt>Billable completes</dt><dd>{invoice.billableCompletes.toLocaleString()}</dd></div>
    </dl>
  </section>;
}
