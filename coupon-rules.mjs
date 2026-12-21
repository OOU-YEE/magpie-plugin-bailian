export const COUPON_RULES_VERSION = 3

export const COUPON_RULE_SOURCES = {
  queryCashCoupons:
    'https://help.aliyun.com/zh/user-center/developer-reference/api-bssopenapi-2017-12-14-querycashcoupons',
  bailianStudentCredit:
    'https://docs.bailian.console.aliyun.com/zh/model-studio/introduction-to-yungongkaiwu',
}

export const COUPON_RULES = {
  version: COUPON_RULES_VERSION,
  updatedAt: '2026-12-21',
  rules: [
    {
      id: 'student-300-bailian',
      enabled: true,
      category: 'bailian',
      confidence: 'verified',
      student: true,
      verifiedAt: '2026-12-21',
      validFrom: null,
      validUntil: null,
      match: {
        productsExactAny: ['通用（不适用商品名单除外）'],
        scenariosAny: ['阿里云按量付费账单'],
        descriptionAny: ['云工开物学生专属'],
        nominalAny: [300],
        grantedFrom: '2025-11-11T00:00:00+08:00',
        grantedUntil: '2027-03-31T23:59:59+08:00',
      },
      reason: 'BSS 返回云工开物学生专属代金券，面额 300 元，适用通用（排除名单除外）并包含按量付费账单',
      sources: [COUPON_RULE_SOURCES.queryCashCoupons, COUPON_RULE_SOURCES.bailianStudentCredit],
    },
    {
      id: 'aliyun-generic-or-bailian-payg',
      enabled: true,
      category: 'bailian',
      confidence: 'verified',
      student: false,
      verifiedAt: '2026-12-21',
      validFrom: null,
      validUntil: null,
      match: {
        productsExactAny: [
          '通用',
          '通用（不适用商品名单除外）',
          'general',
          'all products',
          'general products',
        ],
        productsAny: ['百炼', 'bailian', 'model studio'],
        scenariosAny: ['按量付费', 'pay-as-you-go', 'pay as you go', 'postpaid'],
      },
      reason: '适用产品包含通用或百炼，且适用场景包含按量付费账单',
      sources: [COUPON_RULE_SOURCES.queryCashCoupons, COUPON_RULE_SOURCES.bailianStudentCredit],
    },
    {
      id: 'aliyun-other-products',
      enabled: true,
      category: 'not_bailian',
      confidence: 'verified',
      student: false,
      verifiedAt: '2026-12-21',
      validFrom: null,
      validUntil: null,
      match: {
        productsExactNone: [
          '通用',
          '通用（不适用商品名单除外）',
          'general',
          'all products',
          'general products',
        ],
        productsNone: ['百炼', 'bailian', 'model studio'],
      },
      reason: '适用产品明确列出其他产品，且未包含通用或百炼',
      sources: [COUPON_RULE_SOURCES.queryCashCoupons],
    },
  ],
}
