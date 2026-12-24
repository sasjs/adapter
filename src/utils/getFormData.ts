import { createFormData, type NodeFormData } from '../platform'

export const getFormData = (): NodeFormData | FormData => createFormData()
