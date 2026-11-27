/**
 * Die With Zero / FIRE Simulation Engine
 * Exact mathematical parity with https://www.alphalab.site/fire (module 66678).
 * Works both in browser (window.FireEngine) and Node/CommonJS for automated testing.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.FireEngine = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DEFAULTS = Object.freeze({
    currentAge: 30,
    retirementAge: 65,
    lifeExpectancy: 84,
    currentSavings: 1000000,
    monthlySavings: 20000,
    monthlyExpenses: 40000,
    retirementMonthlyExpenses: 40000,
    monthlyRetirementIncome: 0,
    nominalReturnRate: 0.07,
    inflationRate: 0.03,
    incomeGrowthRate: 0.03,
    isRetired: false,
  });

  // Taiwan Ministry of Interior (內政部簡易生命表) conservative step lookup table
  const LIFE_EXPECTANCY_TABLE = Object.freeze({
    16: 84,
    20: 84,
    25: 84,
    30: 84,
    35: 84,
    40: 84,
    45: 85,
    50: 85,
    55: 86,
    60: 87,
    65: 87,
    70: 88,
    75: 90,
    80: 91,
    85: 93,
    90: 95,
    95: 98,
  });

  function lookupLifeExpectancy(age) {
    const keys = Object.keys(LIFE_EXPECTANCY_TABLE)
      .map(Number)
      .sort((a, b) => a - b);
    let matched = keys[0];
    for (const k of keys) {
      if (age >= k) matched = k;
    }
    return LIFE_EXPECTANCY_TABLE[matched];
  }

  function simulateFire(input) {
    const p = Object.assign({}, DEFAULTS, input || {});
    const realReturn = (1 + p.nominalReturnRate) / (1 + p.inflationRate) - 1;
    const realIncomeGrowth =
      (1 + p.incomeGrowthRate) / (1 + p.inflationRate) - 1;

    const startAge = p.currentAge;
    const endAge = Math.max(p.lifeExpectancy, p.currentAge + 1);
    const retireAge = p.isRetired ? p.currentAge : p.retirementAge;

    let balance = p.currentSavings;
    let monthlySave = p.monthlySavings;

    const projections = [
      {
        age: startAge,
        year: 0,
        balance: balance,
        contributions: 0,
        withdrawals: 0,
        isRetired: p.isRetired,
      },
    ];

    for (let yr = 1; yr <= endAge - startAge; yr++) {
      const age = startAge + yr;
      const isRet = age > retireAge;
      let contributions = 0;
      let withdrawals = 0;
      if (isRet) {
        withdrawals = Math.max(
          0,
          12 * p.retirementMonthlyExpenses - 12 * p.monthlyRetirementIncome
        );
      } else {
        contributions = 12 * monthlySave;
      }
      balance = balance * (1 + realReturn) + contributions - withdrawals;
      projections.push({
        age: age,
        year: yr,
        balance: balance,
        contributions: contributions,
        withdrawals: withdrawals,
        isRetired: isRet,
      });
      monthlySave *= 1 + realIncomeGrowth;
    }

    const retirePoint =
      projections.find((pt) => pt.age === retireAge) ||
      projections[projections.length - 1];
    const depletionPoint = projections.find(
      (pt) => pt.isRetired && pt.balance <= 0 && pt.age < endAge
    );
    const peakBalance = Math.max.apply(
      null,
      projections.map((pt) => pt.balance)
    );
    const finalBalance = projections[projections.length - 1].balance;

    const retiredYearsList = projections.filter((pt) => pt.isRetired);
    let fundedYears = 0;
    for (const pt of retiredYearsList) {
      if (pt.balance > 0) fundedYears++;
      else break;
    }

    return {
      projections: projections,
      realReturn: realReturn,
      retirementBalance: retirePoint.balance,
      peakBalance: peakBalance,
      finalBalance: finalBalance,
      surplus: finalBalance,
      depletionAge: depletionPoint ? depletionPoint.age : null,
      fundedYears: fundedYears,
      yearsInRetirement: Math.max(0, endAge - retireAge),
    };
  }

  /**
   * Solves "你的 Die with Zero 退休數字":
   * Capital needed to retire TODAY and finish with $0 at lifeExpectancy.
   */
  function solveDieWithZeroNumber(input, opts) {
    const options = opts || {};
    const tolerance = options.tolerance != null ? options.tolerance : 1000;
    const maxIter = options.maxIter != null ? options.maxIter : 60;
    const base = Object.assign({}, DEFAULTS, input || {}, {
      isRetired: true,
      monthlyRetirementIncome: 0,
    });

    let low = 0;
    let high = Math.max(100000, 12 * base.monthlyExpenses * 50);

    for (let i = 0; i < 10; i++) {
      if (simulateFire(Object.assign({}, base, { currentSavings: high })).finalBalance > 0) {
        break;
      }
      high *= 2;
      if (high > 1e12) return null;
    }

    for (let i = 0; i < maxIter; i++) {
      const mid = (low + high) / 2;
      const res = simulateFire(Object.assign({}, base, { currentSavings: mid }));
      if (Math.abs(res.finalBalance) < tolerance) return mid;
      if (res.finalBalance > 0) high = mid;
      else low = mid;
    }
    return (low + high) / 2;
  }

  /**
   * Solves "以你現在的資產，每月最多可以花":
   * Maximum sustainable retirement monthly spending so final balance hits $0 at lifeExpectancy.
   */
  function solveMaxMonthlySpend(input, opts) {
    const options = opts || {};
    const tolerance = options.tolerance != null ? options.tolerance : 1000;
    const maxIter = options.maxIter != null ? options.maxIter : 60;
    const base = Object.assign({}, DEFAULTS, input || {});

    let low = 0;
    let high = Math.max(20000, 5 * base.monthlyExpenses);

    for (let i = 0; i < 8; i++) {
      if (
        simulateFire(
          Object.assign({}, base, { retirementMonthlyExpenses: high })
        ).finalBalance <= 0
      ) {
        break;
      }
      high *= 2;
      if (high > 1e8) return high;
    }

    for (let i = 0; i < maxIter; i++) {
      const mid = (low + high) / 2;
      const res = simulateFire(
        Object.assign({}, base, { retirementMonthlyExpenses: mid })
      );
      if (Math.abs(res.finalBalance) < tolerance) return mid;
      if (res.finalBalance > 0) low = mid;
      else high = mid;
    }
    return (low + high) / 2;
  }

  function addCommas(val) {
    return String(val).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function stripTrailingDotZero(str) {
    return str.replace(/\.0$/, "");
  }

  function formatCurrency(val) {
    if (val == null || !Number.isFinite(val)) return "—";
    const rounded = Math.round(val);
    return (
      "$" +
      new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 0 }).format(
        rounded
      )
    );
  }

  function formatCompactTick(val) {
    const num = Number(val);
    const abs = Math.abs(num);
    if (abs >= 1e8) {
      return "$" + stripTrailingDotZero((num / 1e8).toFixed(abs >= 1e9 ? 0 : 1)) + "億";
    }
    if (abs >= 1e4) {
      return (
        "$" +
        addCommas(stripTrailingDotZero((num / 1e4).toFixed(abs >= 1e5 ? 0 : 1))) +
        "萬"
      );
    }
    return "$" + Math.round(num);
  }

  function adjustForDisplayMode(realAmount, year, inflationRate, displayMode) {
    if (displayMode === "nominal") {
      return realAmount * Math.pow(1 + inflationRate, year);
    }
    return realAmount;
  }

  return {
    DEFAULTS: DEFAULTS,
    LIFE_EXPECTANCY_TABLE: LIFE_EXPECTANCY_TABLE,
    lookupLifeExpectancy: lookupLifeExpectancy,
    simulateFire: simulateFire,
    solveDieWithZeroNumber: solveDieWithZeroNumber,
    solveMaxMonthlySpend: solveMaxMonthlySpend,
    formatCurrency: formatCurrency,
    formatCompactTick: formatCompactTick,
    addCommas: addCommas,
    adjustForDisplayMode: adjustForDisplayMode,
  };
});
