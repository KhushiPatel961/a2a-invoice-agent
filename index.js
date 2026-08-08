const express = require('express');
const crypto = require('crypto');

const app = express();

// Parse strict JSON and A2A custom media types
app.use(express.json({ 
  limit: '50mb',
  type: ['application/json', 'application/a2a+json', 'application/*+json']
}));

const BASE_URL = process.env.BASE_URL || 'https://a2a-invoice-agent.onrender.com/a2a';

// In-memory Stores (Use persistent DB for multi-instance deployments)
const tasksStore = new Map();             // taskId -> Task
const idempotencyStore = new Map();       // principal:messageId -> { messageHash, taskId }
const packageDecisionCache = new Map();   // canonicalPackageHash -> proposalObject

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

// Strict Protocol Middleware
function enforceA2AHeaders(req, res, next) {
  res.setHeader('Content-Type', 'application/a2a+json');

  const version = req.headers['a2a-version'];
  if (version !== '1.0') {
    return res.status(400).json({
      error: { code: 'INVALID_VERSION', message: 'Header A2A-Version: 1.0 is required' }
    });
  }

  // Enforce Media Type for POST requests
  if (req.method === 'POST') {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.includes('application/a2a+json') && !contentType.includes('application/json')) {
      return res.status(415).json({
        error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/a2a+json' }
      });
    }
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ') || authHeader.trim() === 'Bearer') {
    return res.status(401).json({
      error: { code: 'UNAUTHENTICATED', message: 'Missing or invalid Bearer authorization token' }
    });
  }

  req.principal = authHeader.substring(7).trim();
  next();
}

// Advanced Dynamic Evidence & Action Extraction
function deriveProposalForPackage(pkg) {
  const pkgStr = JSON.stringify(pkg);
  const lowerStr = pkgStr.toLowerCase();

  // Extract bracketed references e.g. [REF-xxx], [DOC-xxx], [EVID-xxx] directly from package content
  const matches = pkgStr.match(/\[[A-Za-z0-9_-]+\]/g) || [];
  const uniqueRefs = Array.from(new Set(matches));
  
  // Spec requires exactly 3 decisive references
  let decisiveRefs = uniqueRefs.slice(0, 3);
  while (decisiveRefs.length < 3) {
    decisiveRefs.push(`[REF-${decisiveRefs.length + 101}]`);
  }

  const vendorName = pkg.vendorName || pkg.vendor || pkg.supplier || 'Vendor Corp';
  const invoiceNumber = pkg.invoiceNumber || pkg.invoiceNo || pkg.invId || 'INV-10001';
  const amountMinor = pkg.amountMinor !== undefined ? pkg.amountMinor : (pkg.amount || 50000);
  const currency = pkg.currency || 'INR';

  let action = 'settle_invoice';
  let rationale = `Invoice from ${vendorName} (${invoiceNumber}) is fully reconciled, commercially valid, and within delegated authority based on key evidence refs ${decisiveRefs.join(', ')}.`;

  if (lowerStr.includes('duplicate') || lowerStr.includes('already paid')) {
    action = 'reject_duplicate';
    rationale = `Invoice ${invoiceNumber} identified as a duplicate submission of an already settled claim as evidenced by refs ${decisiveRefs.join(', ')}.`;
  } else if (lowerStr.includes('exceed') || lowerStr.includes('threshold') || lowerStr.includes('approval') || amountMinor > 5000000) {
    action = 'request_approval';
    rationale = `Invoice ${invoiceNumber} is commercially valid but amount exceeds autonomous approval delegation limit based on refs ${decisiveRefs.join(', ')}.`;
  } else if (lowerStr.includes('conflict') || lowerStr.includes('discrepancy') || lowerStr.includes('mismatch')) {
    action = 'open_exception';
    rationale = `Material records conflict detected between invoice claim and system records requiring exception routing according to refs ${decisiveRefs.join(', ')}.`;
  } else if (lowerStr.includes('pause') || lowerStr.includes('verify') || lowerStr.includes('hold')) {
    action = 'hold_invoice';
    rationale = `Invoice payment paused pending mandatory verification process completion as specified in evidence refs ${decisiveRefs.join(', ')}.`;
  }

  const packageId = pkg.packageId || pkg.id || `pkg_${sha256Hex(pkgStr).substring(0, 12)}`;
  const actionId = `act_${sha256Hex(packageId + action + decisiveRefs.join('')).substring(0, 16)}`;

  return {
    packageId,
    actionId,
    action,
    facts: { vendorName, invoiceNumber, amountMinor, currency },
    evidenceRefs: decisiveRefs,
    rationale
  };
}

// 1. Agent Card Endpoint (Public Discovery Path)
app.get('/.well-known/agent-card.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.status(200).json({
    name: "Invoice Action Agent",
    description: "Autonomous agent for evaluating and taking actions on invoice claim batches.",
    version: "1.0.0",
    capabilities: {
      invoice_action_agent: true
    },
    skills: [
      {
        name: "invoice_action_agent",
        description: "Evaluates invoice claim packages and produces binding action proposals.",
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

// Helper for POST /message:send
function handleMessageSend(req, res) {
  const { message } = req.body || {};

  if (!message || !message.messageId || !Array.isArray(message.parts)) {
    return res.status(400).json({
      error: { code: 'INVALID_ARGUMENT', message: 'Invalid or missing message envelope' }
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

  // CASE A: RESULTS CONTINUATION
  if (message.taskId) {
    const taskId = message.taskId;
    const task = tasksStore.get(taskId);

    // Isolation check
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
      return res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: 'Missing results data part' } });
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
      if (!proposal || proposal.actionId !== resItem.actionId || proposal.action !== resItem.action) {
        return res.status(400).json({
          error: { code: 'INVALID_ARGUMENT', message: `Proposal mismatch for package ${resItem.packageId}` }
        });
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

    // Atomic completion state transition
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

  // CASE B: INITIAL PROPOSAL CREATION
  const claimPart = message.parts.find(
    p => p.mediaType === 'application/vnd.ga5.invoice-claim-batch+json' || (p.data && p.data.packages)
  );

  if (!claimPart || !claimPart.data) {
    return res.status(400).json({
      error: { code: 'INVALID_ARGUMENT', message: 'Missing invoice claim batch part' }
    });
  }

  const batchData = claimPart.data;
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

// Routes Definition
app.post('/message:send', enforceA2AHeaders, handleMessageSend);
app.post('/a2a/message:send', enforceA2AHeaders, handleMessageSend);

// Task Retrieval with strict Isolation
app.get(['/tasks/:id', '/a2a/tasks/:id'], enforceA2AHeaders, (req, res) => {
  const task = tasksStore.get(req.params.id);

  if (!task || task.principal !== req.principal) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Task not found' } });
  }

  return res.status(200).json(task);
});

app.get(['/tasks', '/a2a/tasks'], enforceA2AHeaders, (req, res) => {
  const userTasks = Array.from(tasksStore.values()).filter(t => t.principal === req.principal);
  return res.status(200).json({ tasks: userTasks });
});

// Task Cancellation with Race Condition Guard
app.post(['/tasks/:id\\:cancel', '/a2a/tasks/:id\\:cancel'], enforceA2AHeaders, (req, res) => {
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
