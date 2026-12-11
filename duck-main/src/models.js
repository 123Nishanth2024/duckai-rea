'use strict';

const MODELS = [
  {
    id: 'gpt-6-luna',
    name: 'GPT-6 Luna',
    provider: 'OpenAI',
    reasoningEfforts: ['none', 'low'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: true,
    webSearch: true,
  },
  {
    id: 'gpt-5.4-mini',
    name: 'GPT-5.4 mini',
    provider: 'OpenAI',
    reasoningEfforts: ['none', 'low', 'medium'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: true,
    webSearch: true,
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    provider: 'Anthropic',
    reasoningEfforts: ['none', 'low'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: false,
    webSearch: true,
  },
  {
    id: 'mistral-small-2603',
    name: 'Mistral Small 4',
    provider: 'Mistral AI',
    reasoningEfforts: [],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: false,
    webSearch: false,
  },
  {
    id: 'tinfoil/gpt-oss-120b',
    name: 'gpt-oss 120B',
    provider: 'OpenAI',
    reasoningEfforts: ['low'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: false,
    webSearch: true,
  },
  {
    id: 'tinfoil/gemma4-31b',
    name: 'Gemma 4 31B',
    provider: 'Google',
    reasoningEfforts: ['none', 'low'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: false,
    webSearch: true,
  },
];

const FREE_MODELS = MODELS.filter((model) => model.tiers.includes('Free')).map((model) => model.id);
const DEFAULT_MODEL = 'gpt-6-luna';

function resolveModel(model) {
  if (!model) return DEFAULT_MODEL;
  const found = MODELS.find((item) => item.id === model);
  return found ? found.id : model;
}

function findModel(model) {
  return MODELS.find((item) => item.id === model) || null;
}

module.exports = { MODELS, FREE_MODELS, DEFAULT_MODEL, resolveModel, findModel };
