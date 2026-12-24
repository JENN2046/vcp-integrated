'use strict';

const { fileURLToPath } = require('node:url');

// Both stdio execution and the pre-dispatch scope use this exact projection.
/**
 * Get a parameter value with AI-friendly fallbacks.
 * Searches candidate names in order, then falls back to case-insensitive matching.
 */
function getParameterValue(parameters, ...candidateNames) {
  if (!parameters || typeof parameters !== 'object') {
    return undefined;
  }

  for (const name of candidateNames) {
    if (Object.prototype.hasOwnProperty.call(parameters, name) && parameters[name] !== undefined) {
      return parameters[name];
    }
  }

  const normalizedCandidateNames = candidateNames.map(name => String(name).toLowerCase());
  for (const [key, value] of Object.entries(parameters)) {
    if (value !== undefined && normalizedCandidateNames.includes(key.toLowerCase())) {
      return value;
    }
  }

  return undefined;
}

function getPathParameter(parameters, ...legacyNames) {
  return getParameterValue(parameters, 'path', 'filePath', 'directoryPath', 'searchPath', ...legacyNames);
}

function getSourcePathParameter(parameters) {
  return getParameterValue(parameters, 'source', 'sourcePath');
}

function getDestinationPathParameter(parameters) {
  return getParameterValue(parameters, 'destination', 'destinationPath');
}

function unwrapLocalFileUrl(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') {
    return inputPath;
  }
  const trimmed = inputPath.trim();
  if (!/^file:\/\//i.test(trimmed)) {
    return inputPath;
  }
  const url = new URL(trimmed);
  if (url.hostname || url.search || url.hash) {
    throw new Error('FileOperator expects a local file URL without host, query, or fragment');
  }
  return fileURLToPath(url);
}

function batchParameters(request, i) {
  const parameters = {};
  Object.keys(request).forEach(key => {
    if (key.match(/\d+$/)?.[0] === String(i) && key !== `command${i}`) {
      const paramName = key.slice(0, -i.toString().length);
      parameters[paramName] = request[key];
    }
  });
  return parameters;
}

module.exports = { getParameterValue, getPathParameter, getSourcePathParameter, getDestinationPathParameter,
  batchParameters, unwrapLocalFileUrl };
