const { khataService } = require('../../services');
const { requirePermission } = require('../../security/permission');
const { getUserIdFromEvent } = require('./index');

const handlers = [
  {
    channel: 'khata:getCustomerKhata',
    handler: async (event, { customerId } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.view');
      return khataService.getCustomerKhata(customerId);
    }
  },
  {
    channel: 'khata:getCurrentBalance',
    handler: async (event, { customerId } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.view');
      return khataService.getCurrentBalance(customerId);
    }
  },
  {
    channel: 'khata:getOutstanding',
    handler: async (event) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.view');
      return khataService.getOutstandingCustomers();
    }
  },
  {
    channel: 'khata:getAllWithBalance',
    handler: async (event) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.view');
      return khataService.getAllCustomersWithBalance();
    }
  },
  {
    channel: 'khata:search',
    handler: async (event, query) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.view');
      return khataService.search(query || {});
    }
  },
  {
    channel: 'khata:recordOpeningBalance',
    handler: async (event, { customerId, amount, notes, transactionDate } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.adjust');
      return khataService.recordOpeningBalance(customerId, amount, userId, notes, transactionDate);
    }
  },
  {
    channel: 'khata:recordDeposit',
    handler: async (event, { customerId, amount, notes, transactionDate } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.adjust');
      return khataService.recordDeposit(customerId, amount, userId, notes, transactionDate);
    }
  },
  {
    channel: 'khata:reduceDeposit',
    handler: async (event, { customerId, amount, notes, reason, transactionDate } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.adjust');
      return khataService.reduceDeposit(customerId, amount, userId, notes, reason, transactionDate);
    }
  },
  {
    channel: 'khata:adjust',
    handler: async (event, { customerId, data } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.adjust');
      return khataService.adjust(customerId, data, userId);
    }
  },
  {
    channel: 'khata:deleteTransaction',
    handler: async (event, { id } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.adjust');
      return khataService.deleteTransaction(id, userId);
    }
  },
  {
    channel: 'khata:updateTransaction',
    handler: async (event, { id, data } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.adjust');
      return khataService.updateTransaction(id, data, userId);
    }
  },
  {
    channel: 'khata:undo',
    handler: async (event, { customerId } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.adjust');
      return khataService.undo(customerId, userId);
    }
  },
  {
    channel: 'khata:redo',
    handler: async (event, { customerId } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.adjust');
      return khataService.redo(customerId, userId);
    }
  },
  {
    channel: 'khata:getUndoRedoStatus',
    handler: async (event, { customerId } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'khata.view');
      return khataService.getUndoRedoStatus(customerId);
    }
  }
];

module.exports = handlers;
