'use strict';

// User-selectable ChatGPT subscription speeds. Standard omits service_tier.
const SUBSCRIPTION_SPEEDS = [
  { id: 'fast', field: 'fastMode', label: 'Fast', requestTier: 'priority' },
  { id: 'ultrafast', field: 'ultraFastMode', label: 'Ultra Fast', requestTier: 'ultrafast' },
];

function subscriptionSpeed(id) {
  return SUBSCRIPTION_SPEEDS.find(speed => speed.id === id);
}

module.exports = { SUBSCRIPTION_SPEEDS, subscriptionSpeed };
