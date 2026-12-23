import * as service from '../services/pools.service.js';
import { createController } from '../utils/controller.js';

export const createPool = createController(service.createPool);

export const pools = createController(service.pools);

export const poolDetails = createController(service.poolDetails);

export const poolWater = createController(service.poolWater);

export const updatePool = createController(service.updatePool);

export const correctPool = createController(service.correctPool);

export const listCorrections = createController(service.listCorrections);

export const reviewCorrection = createController(service.reviewCorrection);

export const addEquipment = createController(service.addEquipment);

export const updateEquipment = createController(service.updateEquipment);

export const replaceEquipment = createController(service.replaceEquipment);

export const listEquipment = createController(service.listEquipment);

export const createDocument = createController(service.createDocument);

export const documents = createController(service.documents);

export const setVisitSlot = createController(service.setVisitSlot);
