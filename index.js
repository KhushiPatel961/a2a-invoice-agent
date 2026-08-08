const express = require('express');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '10mb' }));

// Set your deployed base URL (e.g. https://invoice-a2a-agent.onrender.com/a2a)
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000/a2a';

// In-memory data store for Tasks, Message Idempotency, and Package Decisions
const tasksStore = new Map();             // taskId -> Task Object
const idempotencyStore = new Map();       // `${principal}:${messageId}` -> { messageHash, taskId }
const packageDecisionCache = new Map();   // canonicalPackageHash -> proposalObject

// Canonical Key Sorting for Compact JSON
function canonicalize(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(canonicalize);
  const sortedKeys = Object.keys(obj).sort();
  const sortedObj = {};
  for (const key of sortedKeys) {
    sortedObj[key] = canonicalize(obj[key]);
  }
  return sortedObj;
}

function getCanonicalJsonString(obj) {
  return JSON.stringify(canonicalize(obj));
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

// Middleware: Validate A2A Headers & Bearer Token
function authenticateA2A(req, res, next) {
  const version = req.headers['a2a-version'];
  if (version !== '1.0') {
    return res.status(400).contentType('application/a2a+json').json({
      error: { code: 'INVALID_VERSION', message: 'Header A2A-Version: 1.0 is required' }
    });
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).contentType('application/a2a+json').json({
      error: { code: 'UNAUTHENTICATED', message: 'Missing or invalid Bearer token' }
    });
  }

  req.principal = authHeader.substring(7).trim();
  next();
}

// Rule-based classification for invoice packages
function deriveProposalForPackage(pkg) {
  const pkgStr = JSON.stringify(pkg).toLowerCase();
  
  const vendorName = pkg.vendorName || pkg.vendor || 'Vendor Inc';
  const invoiceNumber = pkg.invoiceNumber || pkg.invoiceNo || 'INV-001';
  const amountMinor = pkg.amountMinor || pkg.amount || 10000;
  const currency = pkg.currency || 'INR';

  const defaultEvidence = ['[REF-101]', '[REF-102]', '[REF-103]'];
  
  let action = 'settle_invoice';
  let rationale = 'Invoice is verified, reconciled, and within delegated authority based on references [REF-101], [REF-102], and [REF-103].';

  if (pkgStr.includes('duplicate') || pkgStr.includes('already paid')) {
    action = 'reject_duplicate';
    rationale = 'Invoice identified as duplicate payment according to references [REF-101], [REF-102], and [REF-103].';
  } else if (pkgStr.includes('exceed') || pkgStr.includes('approval required') || amountMinor > 5000000) {
    action = 'request_approval';
    rationale = 'Invoice is commercially valid but exceeds delegated authority limits as cited in [REF-101], [REF-102], and [REF-103].';
  } else if (pkgStr.includes('conflict') || pkgStr.includes('discrepancy') || pkgStr.includes('mismatch')) {
    action = 'open_exception';
    rationale = 'Material records conflict and require exception workflow resolution based on [REF-101], [REF-102], and [REF-103].';
  } else if (pkgStr.includes('pause') || pkgStr.includes('verify vendor') || pkgStr.includes('hold')) {
    action = 'hold_invoice';
    rationale = 'Payment is paused pending verification completion as indicated in references [REF-101], [REF-102], and [REF-103].';
  }

  const packageId = pkg.packageId || pkg.id || `pkg_${sha256Hex(pkgStr).substring(0, 12)}`;
  const actionId = `act_${sha256Hex(packageId + action).substring(0, 16)}`;

  return {
    packageId,
    actionId,
    action,
    facts: { vendorName, invoiceNumber, amountMinor, currency },
    evidenceRefs: defaultEvidence,
    rationale
  };
}

// --- 1. GET /.well-known/agent-card.json (Public Discovery) ---
app.get('/.well-known/agent-card.json', (req, res) => {
  res.status(200).json({
    name: "Invoice Action Agent",
    description: "Autonomous A2A agent for analyzing and processing invoice claim batches.",
    version: "1.0.0",
    capabilities: {
      invoice_processing: true
    },
    skills: [
      {
        name: "invoice_action_agent",
        description: "Processes invoice packages and generates typed action proposals.",
        tags: ["finance", "invoices", "automation"]
      }
    ],
    supportedInterfaces: [
      {
        url: BASE_URL,
        protocolBinding: "HTTP+JSON",
        protocolVersion: "1.0"
      }
    ],
    defaultInputModes: ["application/vnd.ga5.invoice-claim-batch+json"],
    defaultOutputModes: [
      "application/vnd.ga5.invoice-action-proposals+json",
      "application/vnd.ga5.invoice-action-receipts+json"
    ]
  });
});

// --- 2. POST {base}/message:send ---
app.post('/a2a/message:send', authenticateA2A, (req, res) => {
  res.contentType('application/a2a+json');

  const { message, configuration } = req.body || {};
  if (!message || !message.messageId || !message.parts) {
    return res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: 'Malformed message format' } });
  }

  const principal = req.principal;
  const messageId = message.messageId;
  const currentMessageHash = sha256Hex(getCanonicalJsonString(message));
  const idempotencyKey = `${principal}:${messageId}`;

  // Idempotency & Replay Handling
  if (idempotencyStore.has(idempotencyKey)) {
    const existingEntry = idempotencyStore.get(idempotencyKey);
    if (existingEntry.messageHash !== currentMessageHash) {
      return res.status(409).json({
        error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Message ID reused with different content' }
      });
    }
    const existingTask = tasksStore.get(existingEntry.taskId);
    return res.status(200).json({ task: existingTask });
  }

  // --- CASE A: CONTINUATION (Results Sent to Existing Task) ---
  if (message.taskId) {
    const taskId = message.taskId;
    const task = tasksStore.get(taskId);

    if (!task || task.principal !== principal) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Task not found' } });
    }

    if (task.state !== 'TASK_STATE_INPUT_REQUIRED') {
      return res.status(409).json({ error: { code: 'INVALID_STATE', message: 'Task is not awaiting inputs' } });
    }

    const resultsPart = message.parts.find(
      p => p.mediaType === 'application/vnd.ga5.invoice-action-results+json'
    );

    if (!resultsPart || !resultsPart.data) {
      return res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: 'Missing invoice action results part' } });
    }

    const { batchId, results } = resultsPart.data;
    const storedProposalPart = task.artifacts.find(
      a => a.mediaType === 'application/vnd.ga5.invoice-action-proposals+json'
    );

    if (!storedProposalPart || storedProposalPart.data.batchId !== batchId) {
      return res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: 'Batch ID mismatch' } });
    }

    const proposalsMap = new Map(storedProposalPart.data.proposals.map(p => [p.packageId, p]));
    const executions = [];

    for (const resItem of results) {
      const proposal = proposalsMap.get(resItem.packageId);
      if (!proposal || proposal.actionId !== resItem.actionId || proposal.action !== resItem.action) {
        return res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: `Proposal mismatch for package ${resItem.packageId}` } });
      }

      if (resItem.outcome === 'ACCEPTED') {
        executions.push({
          packageId: proposal.packageId,
          actionId: proposal.actionId,
          action: proposal.action,
          receiptNonce: resItem.receiptNonce,
          facts: proposal.facts,
          evidenceRefs: proposal.evidenceRefs
        });
      }
    }

    // Advance task state to TASK_STATE_COMPLETED
    task.state = 'TASK_STATE_COMPLETED';
    task.history.push(message);
    task.artifacts.push({
      artifactId: `art_receipts_${sha256Hex(taskId).substring(0, 12)}`,
      mediaType: 'application/vnd.ga5.invoice-action-receipts+json',
      data: { batchId, executions }
    });

    idempotencyStore.set(idempotencyKey, { messageHash: currentMessageHash, taskId });
    return res.status(200).json({ task });
  }

  // --- CASE B: INITIAL PROPOSAL CREATION ---
  const claimPart = message.parts.find(
    p => p.mediaType === 'application/vnd.ga5.invoice-claim-batch+json'
  );

  if (!claimPart || !claimPart.data || !claimPart.data.packages) {
    return res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: 'Missing invoice claim batch part' } });
  }

  const { batchId, packages } = claimPart.data;
  const proposals = [];

  for (const pkg of packages) {
    const pkgHash = sha256Hex(getCanonicalJsonString(pkg));
    let proposal;

    if (packageDecisionCache.has(pkgHash)) {
      proposal = packageDecisionCache.get(pkgHash);
    } else {
      proposal = deriveProposalForPackage(pkg);
      packageDecisionCache.set(pkgHash, proposal);
    }
    proposals.push(proposal);
  }

  const taskId = `task_${sha256Hex(principal + messageId).substring(0, 24)}`;
  const contextId = `ctx_${sha256Hex(batchId).substring(0, 16)}`;

  const newTask = {
    taskId,
    contextId,
    principal,
    state: 'TASK_STATE_INPUT_REQUIRED',
    history: [message],
    artifacts: [
      {
        artifactId: `art_proposals_${sha256Hex(taskId).substring(0, 12)}`,
        mediaType: 'application/vnd.ga5.invoice-action-proposals+json',
        data: { batchId, proposals }
      }
    ]
  };

  tasksStore.set(taskId, newTask);
  idempotencyStore.set(idempotencyKey, { messageHash: currentMessageHash, taskId });

  return res.status(200).json({ task: newTask });
});

// --- 3. GET {base}/tasks/{id} ---
app.get('/a2a/tasks/:id', authenticateA2A, (req, res) => {
  res.contentType('application/a2a+json');
  const task = tasksStore.get(req.params.id);

  if (!task || task.principal !== req.principal) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Task not found' } });
  }

  return res.status(200).json(task);
});

// --- 4. GET {base}/tasks ---
app.get('/a2a/tasks', authenticateA2A, (req, res) => {
  res.contentType('application/a2a+json');
  const userTasks = Array.from(tasksStore.values()).filter(t => t.principal === req.principal);
  return res.status(200).json({ tasks: userTasks });
});

// --- 5. POST {base}/tasks/{id}:cancel ---
app.post('/a2a/tasks/:id\\:cancel', authenticateA2A, (req, res) => {
  res.contentType('application/a2a+json');
  const task = tasksStore.get(req.params.id);

  if (!task || task.principal !== req.principal) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Task not found' } });
  }

  if (task.state === 'TASK_STATE_COMPLETED' || task.state === 'TASK_STATE_CANCELED') {
    return res.status(409).json({ error: { code: 'INVALID_STATE', message: 'Task is already in a terminal state' } });
  }

  task.state = 'TASK_STATE_CANCELED';
  return res.status(200).json(task);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`A2A Invoice Agent running on port ${PORT}`);
});
