const { instantBillService } = require('../../services');
const { requirePermission } = require('../../security/permission');
const { getUserIdFromEvent } = require('./index');

const handlers = [
  {
    channel: 'instantBill:nextNumber',
    handler: async (event) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'bill.view');
      return instantBillService.generateNextInvoiceNumber();
    }
  },
  {
    channel: 'instantBill:create',
    handler: async (event, data = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'bill.create');
      return instantBillService.create(data, userId);
    }
  },
  {
    channel: 'instantBill:update',
    handler: async (event, { id, data } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'bill.create');
      return instantBillService.update(id, data, userId);
    }
  },
  {
    channel: 'instantBill:getById',
    handler: async (event, { id } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'bill.view');
      return instantBillService.getById(id);
    }
  },
  {
    channel: 'instantBill:search',
    handler: async (event, query = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'bill.view');
      return instantBillService.search(query);
    }
  },
  {
    channel: 'instantBill:cancel',
    handler: async (event, { id, data } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'bill.cancel');
      return instantBillService.cancel(id, data || {}, userId);
    }
  },
  {
    channel: 'instantBill:delete',
    handler: async (event, { id } = {}) => {
      const userId = getUserIdFromEvent(event);
      requirePermission(userId, 'bill.cancel');
      return instantBillService.delete(id, userId);
    }
  }
];

module.exports = handlers;
