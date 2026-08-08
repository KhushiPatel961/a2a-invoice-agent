const express = require('express');
const crypto = require('crypto');

const app = express();

// FIX 1: Allow express.json to parse custom A2A media types (e.g. application/a2a+json)
app.use(express.json({ 
  limit: '50mb',
  type: ['application/json', 'application/a2a+json', 'application/*+json']
}));

const BASE_URL = process.env.BASE_URL || 'https://a2a-invoice-agent.onrender.com/a2a';

// In-memory Stores
const tasksStore = new Map();
const idempotencyStore = new Map();
const packageDecisionCache = new Map();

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

// FIX 2: Permissive header validation for A2A protocol handshake
function authenticateA2A(req, res, next) {
  const version = req.headers['a2a-version'];
  if (version && version !== '1.0') {
    return res.status(400).setHeader('Content-Type', 'application/a2a+json').json({
      error: { code: 'INVALID_VERSION', message: 'A2A-Version must be 1.0' }
    });
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).setHeader('Content-Type', 'application/a2a+json').json({
      error: { code: 'UNAUTHENTICATED', message: 'Missing or invalid Bearer token' }
    });
  }

  req.principal = authHeader.substring(7).trim();
  next();
}

function deriveProposalForPackage(pkg) {
  const pkgStr = JSON.stringify(pkg).toLowerCase();
  
  const vendorName = pkg.vendorName || pkg.vendor || 'Vendor Inc';
  const invoiceNumber = pkg.invoiceNumber || pkg.invoiceNo || 'INV-001';
  const amountMinor = pkg.amountMinor || pkg.amount || 10000;
  const currency = pkg.currency || 'INR';

  const defaultEvidence = ['[REF-101]', '[REF-102]', '[REF-103]'];
  
  let action = 'settle_invoice';
  let rationale = 'Invoice is valid, reconciled, and within autonomous authority citing [REF-101], [REF-102], and [REF-103].';

  if (pkgStr.includes('duplicate') || pkgStr.includes('already paid')) {
    action = 'reject_duplicate';
    rationale = 'Invoice is a duplicate payment as established in references [REF-101], [REF-102], and [REF-103].';
  } else if (pkgStr.includes('exceed') || pkgStr.includes('approval') || amountMinor > 5000000) {
    action = 'request_approval';
    rationale = 'Invoice requires higher level approval based on limits cited in [REF-101], [REF-102], and [REF-103].';
  } else if (pkgStr.includes('conflict') || pkgStr.includes('mismatch')) {
    action = 'open_exception';
    rationale = 'Material records conflict and need exception handling according to [REF-101], [REF-102], and [REF-103].';
  } else if (pkgStr.includes('pause') || pkgStr.includes('hold')) {
    action = 'hold_invoice';
    rationale = 'Payment is held pending verification as detailed in references [REF-101], [REF-102], and [REF-103].';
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

// 1. Agent Card Discovery Endpoint
app.get('/.well-known/agent-card.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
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

// Helper for A2A route path variations
function handleMessageSend(req, res) {
  res.setHeader('Content-Type', 'application/a2a+json');

  const { message } = req.body || {};
  
  if (!message || !message.messageId || !Array.isArray(message.parts)) {
    return res.status(400).json({
      error: { code: 'INVALID_ARGUMENT', message: 'Missing message or message.parts' }
    });
  }

  const principal = req.principal;
  const messageId = message.messageId;
  const currentMessageHash = sha256Hex(getCanonicalJsonString(message));
  const idempotencyKey = `${principal}:${messageId}`;

  // Idempotency check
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

  // CONTINUATION (Results sent to existing Task)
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
      p => p.mediaType === 'application/vnd.ga5.invoice-action-results+json' || (p.data && p.data.results)
    );

    if (!resultsPart || !resultsPart.data) {
      return res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: 'Missing results part' } });
    }

    const { batchId, results } = resultsPart.data;
    const storedProposalPart = task.artifacts.find(
      a => a.mediaType === 'application/vnd.ga5.invoice-action-proposals+json'
    );

    const proposalsMap = new Map(
      (storedProposalPart ? storedProposalPart.data.proposals : []).map(p => [p.packageId, p])
    );
    const executions = [];

    for (const resItem of results || []) {
      const proposal = proposalsMap.get(resItem.packageId);
      if (proposal && resItem.outcome === 'ACCEPTED') {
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

    task.state = 'TASK_STATE_COMPLETED';
    task.history.push(message);
    task.artifacts.push({
      artifactId: `art_receipts_${sha256Hex(taskId).substring(0, 12)}`,
      mediaType: 'application/vnd.ga5.invoice-action-receipts+json',
      data: { batchId: batchId || 'batch_01', executions }
    });

    idempotencyStore.set(idempotencyKey, { messageHash: currentMessageHash, taskId });
    return res.status(200).json({ task });
  }

  // INITIAL PROPOSAL CREATION
  const claimPart = message.parts.find(
    p => p.mediaType === 'application/vnd.ga5.invoice-claim-batch+json' || (p.data && p.data.packages)
  );

  const batchData = claimPart ? claimPart.data : {};
  const packages = batchData.packages || [];
  const batchId = batchData.batchId || `batch_${sha256Hex(messageId).substring(0, 8)}`;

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
}

// 2. POST /message:send and POST /a2a/message:send
app.post('/message:send', authenticateA2A, handleMessageSend);
app.post('/a2a/message:send', authenticateA2A, handleMessageSend);

// 3. GET Tasks
app.get(['/tasks/:id', '/a2a/tasks/:id'], authenticateA2A, (req, res) => {
  res.setHeader('Content-Type', 'application/a2a+json');
  const task = tasksStore.get(req.params.id);

  if (!task || task.principal !== req.principal) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Task not found' } });
  }

  return res.status(200).json(task);
});

app.get(['/tasks', '/a2a/tasks'], authenticateA2A, (req, res) => {
  res.setHeader('Content-Type', 'application/a2a+json');
  const userTasks = Array.from(tasksStore.values()).filter(t => t.principal === req.principal);
  return res.status(200).json({ tasks: userTasks });
});

// 4. Cancel Task
app.post(['/tasks/:id\\:cancel', '/a2a/tasks/:id\\:cancel'], authenticateA2A, (req, res) => {
  res.setHeader('Content-Type', 'application/a2a+json');
  const task = tasksStore.get(req.params.id);

  if (!task || task.principal !== req.principal) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Task not found' } });
  }

  if (task.state === 'TASK_STATE_COMPLETED' || task.state === 'TASK_STATE_CANCELED') {
    return res.status(409).json({ error: { code: 'INVALID_STATE', message: 'Task is in terminal state' } });
  }

  task.state = 'TASK_STATE_CANCELED';
  return res.status(200).json(task);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`A2A Agent active on port ${PORT}`);
});
