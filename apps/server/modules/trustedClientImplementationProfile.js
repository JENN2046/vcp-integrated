'use strict';

const PROFILES = Object.freeze({
  'vcp_chat.c1.fixture': Object.freeze({
    id: 'vcp_chat.c1.fixture',
    activation: 'TEST_ONLY'
  }),
  // Separate audience. Never admitted to production tools or WebSocket claims.
  'vcp_chat.r3.daily': Object.freeze({id:'vcp_chat.r3.daily', activation:'RESPONSIBILITY_ONLY'}),
  'vcp_chat.c2.r3': Object.freeze({
    id: 'vcp_chat.c2.r3',
    activation: 'ISOLATED_RESEARCH_ONLY'
  }),
  'vcp_chat.c2': Object.freeze({
    id: 'vcp_chat.c2',
    activation: 'PRODUCTION_DISABLED'
  })
});

function profile(store) {
  return store.testOnly ? PROFILES['vcp_chat.c1.fixture'] : PROFILES['vcp_chat.c2'];
}

function productionAdmitted(record) {
  return PROFILES[record?.implementationProfileId]?.activation === 'PRODUCTION_ADMITTED';
}

module.exports = {
  PROFILES,
  profile,
  productionAdmitted
};
