'use strict';

const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { logger } = require('firebase-functions');
const { createWorkflow, WorkflowError } = require('./workflow.cjs');

initializeApp();
const workflow = createWorkflow(getFirestore());

function callable(method) {
  return onCall({ region: 'us-central1', timeoutSeconds: 40 }, async request => {
    try {
      return await workflow[method](request.auth, request.data);
    } catch (issue) {
      if (issue instanceof WorkflowError) throw new HttpsError(issue.code, issue.message);
      logger.error('Returns request failed', { operation: method, code: issue.code });
      throw new HttpsError('internal', 'تعذر تنفيذ العملية. راجع حالة الطلب قبل اعادة المحاولة.');
    }
  });
}

exports.returnsSession = callable('session');
exports.returnsSubmit = callable('submit');
exports.returnsDecide = callable('decide');
