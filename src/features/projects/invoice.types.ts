export type Invoice = {
  number: string;
  issuedAt: string;
  workspaceName: string;
  projectCode: string;
  projectName: string;
  clientPo: string | null;
  clientName: string;
  clientAddress: string | null;
  clientEmail: string | null;
  currency: string;
  total: number;
  lines: Array<{ quantity: number; rate: number; amount: number }>;
  liveStarts: number;
  reached: number;
  grossCompletes: number;
  validCompletes: number;
  billableCompletes: number;
};

export type InvoiceProject = {
  project_code: string;
  project_name: string;
  client_name: string;
  status: string;
  invoice: Invoice | null;
};
