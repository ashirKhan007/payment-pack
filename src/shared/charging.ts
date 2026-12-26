/** The parts of Nchf_ConvergedCharging (3GPP TS 32.291, Release 18) this project uses. */

/** Rating groups tell the charging function which kind of traffic is being paid for. */
export const INTERNET = 1
export const PAYMENTS = 100

export type TriggerType = 'QUOTA_THRESHOLD' | 'QUOTA_EXHAUSTED' | 'VALIDITY_TIME' | 'FORCED_REAUTHORISATION' | 'TIME_LIMIT' | 'FINAL'

export interface UsedUnitContainer {
  localSequenceNumber: number
  totalVolume: number
  quotaManagementIndicator: 'ONLINE_CHARGING'
  triggers: { triggerType: TriggerType; triggerCategory: 'IMMEDIATE_REPORT' }[]
  triggerTimestamp: string
}

export interface MultipleUnitUsage {
  ratingGroup: number
  requestedUnit?: Record<string, never>
  usedUnitContainer?: UsedUnitContainer[]
}

export interface ChargingDataRequest {
  subscriberIdentifier: string
  nfConsumerIdentification: { nodeFunctionality: 'SMF' }
  invocationTimeStamp: string
  invocationSequenceNumber: number
  retransmissionIndicator?: boolean
  notifyUri?: string
  multipleUnitUsage?: MultipleUnitUsage[]
  pDUSessionChargingInformation?: {
    pduSessionInformation: { pduSessionID: number; dnnId: string; pduAddress?: { pduIPv4Address: string } }
  }
}

export interface MultipleUnitInformation {
  ratingGroup: number
  resultCode: 'SUCCESS' | 'QUOTA_LIMIT_REACHED' | 'END_USER_SERVICE_DENIED'
  grantedUnit?: { totalVolume: number }
  validityTime?: number
  volumeQuotaThreshold?: number
  finalUnitIndication?: { finalUnitAction: 'TERMINATE' }
}

export interface ChargingDataResponse {
  invocationTimeStamp: string
  invocationSequenceNumber: number
  multipleUnitInformation?: MultipleUnitInformation[]
}

export interface ChargingNotifyRequest {
  notificationType: 'REAUTHORIZATION'
  reauthorizationDetails?: { ratingGroup: number }[]
}
