import React, { useEffect, useMemo, useState } from "react";
import { Download, Settings } from "lucide-react";
import * as XLSX from "xlsx";
import HeaderBar from "../layout/HeaderBar";
import PageContainer from "../layout/PageContainer";
import { useHotelContext } from "../../contexts/HotelContext";
import {
  auth,
  collection,
  db,
  getDocs,
  signOut,
  doc,
  getDoc,
  setDoc,
  writeBatch,
} from "../../firebaseConfig";


const REQUIRED_HEADERS = [
  "EXTERNAL_REFERENCE",
  "ARRIVAL",
  "PRODUCTS",
  "MARKET_CODE",
  "RATE_CODE",
  "DEPARTURE",
  "ADULTS",
];

const formatDateKey = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const parseIsoDate = (value) => {
  const normalized = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return null;
  const [year, month, day] = normalized.split("-").map(Number);
  const parsed = new Date(year, month - 1, day);
  const isValidDate =
    parsed.getFullYear() === year &&
    parsed.getMonth() === month - 1 &&
    parsed.getDate() === day;
  return isValidDate ? parsed : null;
};

const subtractDays = (date, days) => {
  const nextDate = new Date(date);
  nextDate.setDate(nextDate.getDate() - days);
  return nextDate;
};

const parseDdMmYy = (value) => {
  const normalized = String(value ?? "").trim();
  if (!normalized) return "";

  const digitsOnly = normalized.replace(/[^\d]/g, "");
  let day = 0;
  let month = 0;
  let year = 0;

  if (digitsOnly.length === 6) {
    day = Number(digitsOnly.slice(0, 2));
    month = Number(digitsOnly.slice(2, 4));
    year = 2000 + Number(digitsOnly.slice(4, 6));
  } else if (digitsOnly.length === 8) {
    day = Number(digitsOnly.slice(0, 2));
    month = Number(digitsOnly.slice(2, 4));
    year = Number(digitsOnly.slice(4, 8));
  } else {
    return "";
  }

  const parsed = new Date(year, month - 1, day);
  const isValidDate =
    parsed.getFullYear() === year &&
    parsed.getMonth() === month - 1 &&
    parsed.getDate() === day;

  if (!isValidDate) return "";

  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

const normalizeTsvRows = (rawText) => {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const headerLine = lines.shift();

  if (!headerLine) return null;

  const headers = headerLine.split("\t").map((header) => header.trim());
  const expectedColumnCount = headers.length;
  const billToIndex = headers.indexOf("BILL_TO_ADDRESS");
  const rows = [];
  let currentColumns = null;

  const normalizeColumns = (columns) => {
    if (columns.length > expectedColumnCount) {
      return [
        ...columns.slice(0, expectedColumnCount - 1),
        columns.slice(expectedColumnCount - 1).join("\t"),
      ];
    }
    if (columns.length < expectedColumnCount) {
      return [...columns, ...Array(expectedColumnCount - columns.length).fill("")];
    }
    return columns;
  };

  const appendContinuation = (line) => {
    if (!currentColumns) return;
    const targetIndex =
      billToIndex >= 0 ? billToIndex : Math.max(currentColumns.length - 1, 0);

    while (currentColumns.length <= targetIndex) currentColumns.push("");

    if (line.includes("\t")) {
      const [addressPart, ...rest] = line.split("\t");
      currentColumns[targetIndex] = `${currentColumns[targetIndex]} ${addressPart}`.trim();
      if (rest.length) currentColumns.push(...rest);
      return;
    }

    currentColumns[targetIndex] = `${currentColumns[targetIndex]} ${line}`.trim();
  };

  lines.forEach((line) => {
    if (!line) return;

    if (!currentColumns) {
      currentColumns = line.split("\t");
      return;
    }

    if (line.startsWith("\t")) {
      rows.push(normalizeColumns(currentColumns));
      currentColumns = line.split("\t");
      return;
    }

    appendContinuation(line);
  });

  if (currentColumns) rows.push(normalizeColumns(currentColumns));
  return { headers, rows };
};

const parseTsv = (rawText) => {
  const normalizedRows = normalizeTsvRows(rawText);
  if (!normalizedRows) return null;

  const { headers, rows } = normalizedRows;
  const missing = REQUIRED_HEADERS.filter((header) => !headers.includes(header));
  if (missing.length) throw new Error(`Ontbrekende kolommen: ${missing.join(", ")}`);

  const indexMap = headers.reduce((acc, header, index) => {
    acc[header] = index;
    return acc;
  }, {});

  const getValue = (row, header) => {
    const index = indexMap[header];
    if (index === undefined) return "";
    return String(row[index] ?? "").trim();
  };

  const mappedRows = rows.map((row) => {
    const addedPackages = getValue(row, "PRODUCTS")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

    return {
      reservationNumber: getValue(row, "EXTERNAL_REFERENCE"),
      fullName: getValue(row, "FULL_NAME"),
      dateOfArrival: parseDdMmYy(getValue(row, "ARRIVAL")),
      addedPackages,
      marketCode: getValue(row, "MARKET_CODE"),
      rateCode: getValue(row, "RATE_CODE"),
      dateOfDeparture: parseDdMmYy(getValue(row, "DEPARTURE")),
      adults: Number(getValue(row, "ADULTS") || 0),
    };
  });

  const validRows = mappedRows.filter((row) => row.marketCode);
  return {
    rows: validRows,
    skippedMarketCode: mappedRows.length - validRows.length,
    totalRows: mappedRows.length,
  };
};

const enumerateDateKeys = (startKey, endKey) => {
  const startDate = parseIsoDate(startKey);
  const endDate = parseIsoDate(endKey);
  if (!startDate || !endDate) return [];

  const [from, to] =
    startDate.getTime() <= endDate.getTime()
      ? [startDate, endDate]
      : [endDate, startDate];

  const keys = [];
  const cursor = new Date(from);
  while (cursor.getTime() <= to.getTime()) {
    keys.push(formatDateKey(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }

  return keys;
};

const createTrackedPackage = () => ({
  id: `tracked-package-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  name: "",
  price: "",
  type: "perAdult",
});

const normalizePackageName = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

const parseAddedPackageEntry = (value) => {
  const rawValue = String(value || "").trim();
  const offsetMatch = rawValue.match(/^-(\d+)\*(.+)$/);
  if (!offsetMatch) {
    return { normalizedName: normalizePackageName(rawValue), adultOffset: 0 };
  }

  return {
    normalizedName: normalizePackageName(offsetMatch[2]),
    adultOffset: Number(offsetMatch[1]) || 0,
  };
};

const calculateRoomNights = (row) => {
  const arrivalDate = parseIsoDate(row?.dateOfArrival);
  const departureDate = parseIsoDate(row?.dateOfDeparture);

  if (!arrivalDate || !departureDate) return 1;

  const millisecondsPerDay = 24 * 60 * 60 * 1000;
  const nights = Math.round((departureDate.getTime() - arrivalDate.getTime()) / millisecondsPerDay);
  return Math.max(nights, 1);
};

const calculatePackageTotals = (sourceRows, packages) => {
  const packageSummaries = packages
    .map((pkg) => {
      const normalizedName = normalizePackageName(pkg.name);
      if (!normalizedName) return null;
      const unitPrice = Number(pkg.price) || 0;

      const summary = sourceRows.reduce(
        (accumulator, row) => {
          const rowPackages = Array.isArray(row.addedPackages) ? row.addedPackages : [];
          const adults = Number.isFinite(Number(row.adults)) ? Number(row.adults) : 0;
          const matchingEntries = rowPackages
            .map((item) => parseAddedPackageEntry(item))
            .filter((entry) => entry.normalizedName === normalizedName);

          if (!matchingEntries.length) return accumulator;

          const effectiveAdultOffset = Math.max(
            ...matchingEntries.map((entry) => entry.adultOffset),
          );
          const packageAdults = Math.max(adults - effectiveAdultOffset, 0);
          const roomNights = calculateRoomNights(row);
          const packageAdultRoomNights = packageAdults * roomNights;
          const packageAmount =
            pkg.type === "perReservation"
              ? unitPrice * roomNights
              : unitPrice * packageAdultRoomNights;

          return {
            reservationCount: accumulator.reservationCount + 1,
            totalRoomNights: accumulator.totalRoomNights + roomNights,
            totalAdults: accumulator.totalAdults + packageAdultRoomNights,
            totalIncludedVat: accumulator.totalIncludedVat + packageAmount,
          };
        },
        { reservationCount: 0, totalRoomNights: 0, totalAdults: 0, totalIncludedVat: 0 },
      );

      return { ...pkg, ...summary };
    })
    .filter(Boolean);

  const totals = packageSummaries.reduce(
    (accumulator, pkg) => ({
      reservationCount: accumulator.reservationCount + pkg.reservationCount,
      totalRoomNights: accumulator.totalRoomNights + pkg.totalRoomNights,
      totalAdults: accumulator.totalAdults + pkg.totalAdults,
      totalIncludedVat: accumulator.totalIncludedVat + pkg.totalIncludedVat,
    }),
    { reservationCount: 0, totalRoomNights: 0, totalAdults: 0, totalIncludedVat: 0 },
  );

  return { packageSummaries, totals };
};

export default function BreakfastTrackerPage() {
  const { hotelUid } = useHotelContext();
  const [rows, setRows] = useState([]);
  const [status, setStatus] = useState({ type: "idle", message: "" });
  const [trackedPackages, setTrackedPackages] = useState([]);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isRangePickerOpen, setIsRangePickerOpen] = useState(false);
  const [dateRange, setDateRange] = useState({ start: "", end: "" });
  const [pendingRange, setPendingRange] = useState({ start: "", end: "" });
  const [importDate, setImportDate] = useState("");
  const [sortConfig, setSortConfig] = useState({
    key: "reservationNumber",
    direction: "asc",
  });
  const todayKey = useMemo(() => formatDateKey(new Date()), []);
  const todayLabel = useMemo(
    () =>
      new Date().toLocaleDateString(undefined, {
        weekday: "long",
        month: "long",
        day: "numeric",
      }),
    [],
  );

  const handleLogout = async () => {
    await signOut(auth);
    sessionStorage.clear();
    window.location.href = "/login";
  };

  const fetchRowsForDate = async (dateKey) => {
    if (!hotelUid || !dateKey) return [];
    const stayDateCollectionRef = collection(
      db,
      `hotels/${hotelUid}/arrivalsPackages/arrivalsPackagesPerStayDate/${dateKey}`,
    );
    const snapshot = await getDocs(stayDateCollectionRef);
    return snapshot.docs.map((docSnap) => ({
      id: `${dateKey}-${docSnap.id}`,
      stayDateKey: dateKey,
      ...docSnap.data(),
    }));
  };

  const findMostRecentDateWithReservations = async (
    startDate,
    maxDaysToCheck = 365,
  ) => {
    for (let daysBack = 0; daysBack <= maxDaysToCheck; daysBack += 1) {
      const candidateDate = subtractDays(startDate, daysBack);
      const candidateDateKey = formatDateKey(candidateDate);
      const candidateRows = await fetchRowsForDate(candidateDateKey);
      if (candidateRows.length) {
        return candidateDateKey;
      }
    }
    return null;
  };

  const loadRowsForRange = async (startKey, endKey) => {
    const keys = enumerateDateKeys(startKey, endKey);
    if (!keys.length) {
      setRows([]);
      return;
    }

    const rowsPerDate = await Promise.all(keys.map((key) => fetchRowsForDate(key)));
    const mergedRows = rowsPerDate
      .flat()
      .sort((a, b) => String(a.reservationNumber || "").localeCompare(String(b.reservationNumber || "")));
    setRows(mergedRows);
  };

  const loadSettingsAndInitialRows = async () => {
    if (!hotelUid) {
      setRows([]);
      setDateRange({ start: "", end: "" });
      setPendingRange({ start: "", end: "" });
      setImportDate("");
      setTrackedPackages([]);
      return;
    }

    const settingsRef = doc(db, `hotels/${hotelUid}/settings`, hotelUid);
    const settingsSnap = await getDoc(settingsRef);
    const settings = settingsSnap.exists() ? settingsSnap.data() : {};
    const storedPackages = Array.isArray(settings?.breakfastTrackerTrackedPackages)
      ? settings.breakfastTrackerTrackedPackages
      : [];

    setTrackedPackages(
      storedPackages.map((pkg) => ({
        id: `tracked-package-${
          typeof crypto !== "undefined" && crypto.randomUUID
            ? crypto.randomUUID()
            : Math.random().toString(16).slice(2)
        }`,
        name: String(pkg?.name || ""),
        price: String(pkg?.price ?? ""),
        type: pkg?.type === "perReservation" ? "perReservation" : "perAdult",
      })),
    );

    const recentDate = await findMostRecentDateWithReservations(parseIsoDate(todayKey) || new Date());
    const selectedDate = recentDate || todayKey;
    const initialRange = { start: selectedDate, end: selectedDate };
    setDateRange(initialRange);
    setPendingRange(initialRange);
    setImportDate(selectedDate);
    await loadRowsForRange(selectedDate, selectedDate);
  };

  const persistTrackedPackages = async (nextPackages) => {
    if (!hotelUid) return;
    const settingsRef = doc(db, `hotels/${hotelUid}/settings`, hotelUid);
    const payload = nextPackages
      .map((pkg) => ({
        name: String(pkg.name || "").trim(),
        price: Number(pkg.price) || 0,
        type: pkg.type === "perReservation" ? "perReservation" : "perAdult",
      }))
      .filter((pkg) => pkg.name);

    await setDoc(
      settingsRef,
      { breakfastTrackerTrackedPackages: payload },
      { merge: true },
    );
  };

  const updateTrackedPackages = (updater) => {
    setTrackedPackages((prev) => {
      const nextPackages = typeof updater === "function" ? updater(prev) : updater;
      persistTrackedPackages(nextPackages).catch((error) => {
        console.error(error);
        setStatus({
          type: "error",
          message: "Opslaan van package settings is mislukt.",
        });
      });
      return nextPackages;
    });
  };

  useEffect(() => {
    loadSettingsAndInitialRows().catch((error) => {
      console.error(error);
      setStatus({ type: "error", message: "Laden van data is mislukt." });
    });
  }, [hotelUid, todayKey]);

  const todayOverview = useMemo(
    () =>
      rows.reduce(
        (accumulator, row) => {
          const roomNights = calculateRoomNights(row);
          return {
            totalReservations: accumulator.totalReservations + 1,
            totalRoomNights: accumulator.totalRoomNights + roomNights,
          };
        },
        { totalReservations: 0, totalRoomNights: 0 },
      ),
    [rows],
  );

  const trackedPackageTotals = useMemo(
    () => calculatePackageTotals(rows, trackedPackages),
    [trackedPackages, rows],
  );

  const sortedRows = useMemo(() => {
    const getSortValue = (row) => {
      if (sortConfig.key === "adults") return Number(row.adults) || 0;
      if (sortConfig.key === "fullName") return String(row.fullName || "").toLowerCase();
      if (sortConfig.key === "stayDateKey") return parseIsoDate(row.stayDateKey)?.getTime() || 0;
      if (sortConfig.key === "dateOfArrival" || sortConfig.key === "dateOfDeparture") {
        return parseIsoDate(row[sortConfig.key])?.getTime() || 0;
      }
      if (sortConfig.key === "addedPackages") {
        return (Array.isArray(row.addedPackages) ? row.addedPackages : []).join(", ").toLowerCase();
      }
      return String(row[sortConfig.key] || row.id || "").toLowerCase();
    };

    return [...rows].sort((a, b) => {
      const aValue = getSortValue(a);
      const bValue = getSortValue(b);
      if (aValue < bValue) return sortConfig.direction === "asc" ? -1 : 1;
      if (aValue > bValue) return sortConfig.direction === "asc" ? 1 : -1;
      return 0;
    });
  }, [rows, sortConfig]);

  const handleSort = (key) => {
    setSortConfig((previous) =>
      previous.key === key
        ? { key, direction: previous.direction === "asc" ? "desc" : "asc" }
        : { key, direction: "asc" },
    );
  };

  const applyDateRangeFilter = async () => {
    if (!pendingRange.start || !pendingRange.end) {
      setStatus({ type: "error", message: "Selecteer een start- en einddatum." });
      return;
    }

    const nextRange = { start: pendingRange.start, end: pendingRange.end };
    setDateRange(nextRange);
    setIsRangePickerOpen(false);
    await loadRowsForRange(nextRange.start, nextRange.end);
  };

  const handleExcelExport = () => {
    if (!rows.length) {
      setStatus({
        type: "error",
        message: "Geen reservaties beschikbaar om te exporteren.",
      });
      return;
    }

    const rowsByMonth = rows.reduce((months, row) => {
      const monthKey = String(row.stayDateKey || row.dateOfArrival || "").slice(0, 7);
      const validMonthKey = /^\d{4}-\d{2}$/.test(monthKey) ? monthKey : "Onbekend";
      if (!months.has(validMonthKey)) months.set(validMonthKey, []);
      months.get(validMonthKey).push(row);
      return months;
    }, new Map());

    const workbook = XLSX.utils.book_new();
    [...rowsByMonth.entries()]
      .sort(([monthA], [monthB]) => monthA.localeCompare(monthB))
      .forEach(([monthKey, monthRows]) => {
        const monthDate = parseIsoDate(`${monthKey}-01`);
        const monthLabel = monthDate
          ? monthDate.toLocaleDateString("nl-BE", { month: "long", year: "numeric" })
          : monthKey;
        const overview = monthRows.reduce(
          (totals, row) => ({
            reservations: totals.reservations + 1,
            roomNights: totals.roomNights + calculateRoomNights(row),
          }),
          { reservations: 0, roomNights: 0 },
        );
        const packageTotals = calculatePackageTotals(monthRows, trackedPackages);
        const exportRows = [
          ["Breakfast Tracker - maandoverzicht"],
          ["Maand", monthLabel],
          ["Geselecteerde periode", `${dateRange.start} t.e.m. ${dateRange.end}`],
          [],
          ["Overzicht"],
          ["Reservaties", overview.reservations],
          ["Roomnights", overview.roomNights],
          [],
          [
            "Package",
            "Reservaties",
            "Roomnights",
            "Adult roomnights",
            "Totaal incl. btw",
          ],
          ...packageTotals.packageSummaries.map((pkg) => [
            pkg.name,
            pkg.reservationCount,
            pkg.totalRoomNights,
            pkg.totalAdults,
            pkg.totalIncludedVat,
          ]),
          [
            "Totaal packages",
            packageTotals.totals.reservationCount,
            packageTotals.totals.totalRoomNights,
            packageTotals.totals.totalAdults,
            packageTotals.totals.totalIncludedVat,
          ],
          [],
          [
            "Stay Date",
            "Reservation Number",
            "Name",
            "Market Code",
            "Adults",
            "Arrival",
            "Departure",
            "Packages",
          ],
          ...monthRows
            .sort((rowA, rowB) =>
              String(rowA.stayDateKey || "").localeCompare(String(rowB.stayDateKey || "")),
            )
            .map((row) => [
              row.stayDateKey || "",
              row.reservationNumber || "",
              row.fullName || "",
              row.marketCode || "",
              Number(row.adults) || 0,
              row.dateOfArrival || "",
              row.dateOfDeparture || "",
              (Array.isArray(row.addedPackages) ? row.addedPackages : []).join(", "),
            ]),
        ];
        const worksheet = XLSX.utils.aoa_to_sheet(exportRows);
        worksheet["!cols"] = [
          { wch: 24 },
          { wch: 22 },
          { wch: 24 },
          { wch: 20 },
          { wch: 18 },
          { wch: 14 },
          { wch: 14 },
          { wch: 40 },
        ];
        XLSX.utils.book_append_sheet(workbook, worksheet, monthKey);
      });

    const rangeLabel =
      dateRange.start === dateRange.end
        ? dateRange.start
        : `${dateRange.start}_${dateRange.end}`;
    XLSX.writeFile(workbook, `breakfast-overview-${rangeLabel || "export"}.xlsx`);
    setStatus({ type: "success", message: "Excel maandoverzicht is gedownload." });
  };

  const handleImport = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (!file || !hotelUid) return;

    const importDateKey = importDate || dateRange.start || todayKey;

    if (!parseIsoDate(importDateKey)) {
      setStatus({ type: "error", message: "Selecteer een geldige upload datum." });
      return;
    }

    try {
      const rawText = await file.text();
      const parsed = parseTsv(rawText);
      if (!parsed?.rows?.length) {
        setStatus({
          type: "error",
          message: "Geen geldige rijen gevonden in het bestand.",
        });
        return;
      }

      const batch = writeBatch(db);
      let importedRows = 0;

      parsed.rows.forEach((row) => {
        if (!row.reservationNumber) return;

        const docRef = doc(
          db,
          `hotels/${hotelUid}/arrivalsPackages/arrivalsPackagesPerStayDate/${importDateKey}/${row.reservationNumber}`,
        );
        batch.set(
          docRef,
          {
            ...row,
            fullName: String(row.fullName || ""),
          },
          { merge: true },
        );
        importedRows += 1;
      });

      await batch.commit();

      const skippedInfo = parsed.skippedMarketCode
        ? ` (${parsed.skippedMarketCode} rij(en) met lege MARKET_CODE overgeslagen)`
        : "";
      setStatus({
        type: "success",
        message: `Import gelukt naar arrivalsPackagesPerStayDate/${importDateKey} (${importedRows} van ${parsed.totalRows} rijen).${skippedInfo}`,
      });

      if (!dateRange.start || !dateRange.end) {
        const importedRange = { start: importDateKey, end: importDateKey };
        setDateRange(importedRange);
        setPendingRange(importedRange);
        await loadRowsForRange(importDateKey, importDateKey);
      } else {
        await loadRowsForRange(dateRange.start, dateRange.end);
      }
    } catch (error) {
      console.error(error);
      setStatus({ type: "error", message: error.message || "Import mislukt." });
    }
  };

  return (
    <>
      <HeaderBar today={todayLabel} onLogout={handleLogout} />
      <PageContainer title="Breakfast Tracker">
        <div className="space-y-4">
          <div className="rounded border border-gray-200 bg-white px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-gray-800">Today's Overview</h2>
                <div className="mt-2 flex flex-wrap gap-4 text-sm text-gray-700">
                  <p>
                    Reservations: <span className="font-semibold">{todayOverview.totalReservations}</span>
                  </p>
                  <p>
                    Roomnights: <span className="font-semibold">{todayOverview.totalRoomNights}</span>
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-end justify-end gap-2">
                <label className="text-sm text-gray-700">
                  Upload datum
                  <input
                    type="date"
                    className="mt-1 block rounded border border-gray-300 px-3 py-2 text-sm"
                    value={importDate}
                    onChange={(event) => setImportDate(event.target.value)}
                  />
                </label>
                <label className="inline-flex cursor-pointer items-center rounded bg-[#b41f1f] px-4 py-2 text-sm font-semibold text-white hover:bg-[#991919]">
                  Import stayovers
                  <input
                    type="file"
                    accept=".csv,.txt"
                    className="hidden"
                    onChange={handleImport}
                  />
                </label>
                <button
                  type="button"
                  className="rounded border border-gray-300 p-2 text-gray-700 hover:bg-gray-50"
                  onClick={() => setIsSettingsOpen(true)}
                  aria-label="Open package settings"
                >
                  <Settings className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="mt-3 space-y-1 text-sm text-gray-700">
              {trackedPackageTotals.packageSummaries.length ? (
                <>
                  {trackedPackageTotals.packageSummaries.map((pkg) => (
                    <p key={pkg.id || pkg.name}>
                      {pkg.name}: <span className="font-semibold">{pkg.reservationCount}</span> reservaties /{" "}
                      <span className="font-semibold">{pkg.totalRoomNights}</span> roomnights /{" "}
                      <span className="font-semibold">{pkg.totalAdults}</span> adult roomnights — Total Included Vat:{" "}
                      <span className="font-semibold">€ {pkg.totalIncludedVat.toFixed(2)}</span>
                    </p>
                  ))}
                  <div className="mt-2 border-t border-gray-200 pt-2 text-gray-800">
                    <p>
                      Totaal: <span className="font-semibold">{trackedPackageTotals.totals.reservationCount}</span>{" "}
                      reservaties / <span className="font-semibold">{trackedPackageTotals.totals.totalRoomNights}</span>{" "}
                      roomnights / <span className="font-semibold">{trackedPackageTotals.totals.totalAdults}</span>{" "}
                      adult roomnights — <span className="font-semibold">€ {trackedPackageTotals.totals.totalIncludedVat.toFixed(2)}</span>
                    </p>
                  </div>
                </>
              ) : (
                <p className="text-gray-500">Geen package tracking ingesteld.</p>
              )}
            </div>
          </div>

          <div className="relative flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <p className="text-sm text-gray-600">Overzicht voor</p>
              <button
                type="button"
                className="rounded border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50"
                onClick={() => setIsRangePickerOpen((prev) => !prev)}
              >
                {dateRange.start && dateRange.end
                  ? `${dateRange.start} t.e.m. ${dateRange.end}`
                  : "Selecteer range"}
              </button>
            </div>
            <button
              type="button"
              className="inline-flex items-center gap-2 rounded bg-[#b41f1f] px-3 py-2 text-sm font-semibold text-white hover:bg-[#991919] disabled:cursor-not-allowed disabled:bg-gray-300"
              onClick={handleExcelExport}
              disabled={!rows.length}
            >
              <Download className="h-4 w-4" />
              Download Excel per maand
            </button>
            {isRangePickerOpen ? (
              <div className="absolute left-0 top-10 z-20 w-full max-w-md rounded border border-gray-200 bg-white p-3 shadow-lg">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-sm text-gray-700">
                    Van
                    <input
                      type="date"
                      className="mt-1 w-full rounded border border-gray-300 px-2 py-1 text-sm"
                      value={pendingRange.start}
                      onChange={(event) =>
                        setPendingRange((prev) => ({ ...prev, start: event.target.value }))
                      }
                    />
                  </label>
                  <label className="text-sm text-gray-700">
                    Tot
                    <input
                      type="date"
                      className="mt-1 w-full rounded border border-gray-300 px-2 py-1 text-sm"
                      value={pendingRange.end}
                      onChange={(event) =>
                        setPendingRange((prev) => ({ ...prev, end: event.target.value }))
                      }
                    />
                  </label>
                </div>
                <div className="mt-3 flex justify-end gap-2">
                  <button
                    type="button"
                    className="rounded border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50"
                    onClick={() => setIsRangePickerOpen(false)}
                  >
                    Annuleren
                  </button>
                  <button
                    type="button"
                    className="rounded bg-[#b41f1f] px-3 py-1.5 text-sm font-semibold text-white hover:bg-[#991919]"
                    onClick={applyDateRangeFilter}
                  >
                    Filter
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {status.message ? (
            <div
              className={`rounded border px-3 py-2 text-sm ${
                status.type === "error"
                  ? "border-red-300 bg-red-50 text-red-700"
                  : "border-green-300 bg-green-50 text-green-700"
              }`}
            >
              {status.message}
            </div>
          ) : null}

          <div className="rounded border border-gray-200 bg-white">
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="bg-gray-50">
                  <tr>
                    {[
                      { label: "Stay Date", key: "stayDateKey" },
                      { label: "Reservation Number", key: "reservationNumber" },
                      { label: "Name", key: "fullName" },
                      { label: "Market Code", key: "marketCode" },
                      { label: "Adults", key: "adults" },
                      { label: "Arrival", key: "dateOfArrival" },
                      { label: "Departure", key: "dateOfDeparture" },
                      { label: "Packages", key: "addedPackages" },
                    ].map((column) => (
                      <th key={column.key} className="px-4 py-3 text-left font-semibold text-gray-700">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 hover:text-gray-900"
                          onClick={() => handleSort(column.key)}
                        >
                          {column.label}
                          {sortConfig.key === column.key
                            ? sortConfig.direction === "asc"
                              ? "↑"
                              : "↓"
                            : "↕"}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sortedRows.length ? (
                    sortedRows.map((row) => {
                      const packages = Array.isArray(row.addedPackages) ? row.addedPackages : [];
                      return (
                        <tr key={row.id} className="border-t border-gray-100">
                          <td className="px-4 py-3">{row.stayDateKey || "-"}</td>
                          <td className="px-4 py-3">{row.reservationNumber || row.id}</td>
                          <td className="px-4 py-3">{row.fullName || "-"}</td>
                          <td className="px-4 py-3">{row.marketCode || "-"}</td>
                          <td className="px-4 py-3">{row.adults ?? 0}</td>
                          <td className="px-4 py-3">{row.dateOfArrival || "-"}</td>
                          <td className="px-4 py-3">{row.dateOfDeparture || "-"}</td>
                          <td className="px-4 py-3">{packages.join(", ") || "-"}</td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td className="px-4 py-6 text-center text-gray-500" colSpan={8}>
                        Geen reservaties gevonden voor de geselecteerde range.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {isSettingsOpen ? (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
              <div className="w-full max-w-2xl rounded bg-white p-4 shadow-lg">
                <h3 className="text-base font-semibold text-gray-900">Package tracking settings</h3>
                <p className="mt-1 text-sm text-gray-600">
                  Definieer welke packages je wil tracken voor VAT en kies prijs per adult of per reservatie.
                </p>

                <div className="mt-4 space-y-3">
                  {trackedPackages.length ? (
                    trackedPackages.map((pkg) => (
                      <div key={pkg.id} className="grid gap-2 rounded border border-gray-200 p-3 md:grid-cols-12">
                        <input
                          type="text"
                          placeholder="Package naam"
                          className="rounded border border-gray-300 px-3 py-2 text-sm md:col-span-4"
                          value={pkg.name}
                          onChange={(event) =>
                            updateTrackedPackages((prev) =>
                              prev.map((item) =>
                                item.id === pkg.id ? { ...item, name: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          placeholder="Prijs"
                          className="rounded border border-gray-300 px-3 py-2 text-sm md:col-span-3"
                          value={pkg.price}
                          onChange={(event) =>
                            updateTrackedPackages((prev) =>
                              prev.map((item) =>
                                item.id === pkg.id ? { ...item, price: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <select
                          className="rounded border border-gray-300 px-3 py-2 text-sm md:col-span-3"
                          value={pkg.type}
                          onChange={(event) =>
                            updateTrackedPackages((prev) =>
                              prev.map((item) =>
                                item.id === pkg.id ? { ...item, type: event.target.value } : item,
                              ),
                            )
                          }
                        >
                          <option value="perAdult">Per adult</option>
                          <option value="perReservation">Per reservatie</option>
                        </select>
                        <button
                          type="button"
                          className="rounded border border-red-300 px-3 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 md:col-span-2"
                          onClick={() =>
                            updateTrackedPackages((prev) => prev.filter((item) => item.id !== pkg.id))
                          }
                        >
                          Verwijder
                        </button>
                      </div>
                    ))
                  ) : (
                    <p className="text-sm text-gray-500">Nog geen packages ingesteld.</p>
                  )}
                </div>

                <div className="mt-4 flex flex-wrap justify-between gap-2">
                  <button
                    type="button"
                    className="rounded border border-gray-300 px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50"
                    onClick={() => updateTrackedPackages((prev) => [...prev, createTrackedPackage()])}
                  >
                    Package toevoegen
                  </button>
                  <button
                    type="button"
                    className="rounded bg-[#b41f1f] px-3 py-2 text-sm font-semibold text-white hover:bg-[#991919]"
                    onClick={() => setIsSettingsOpen(false)}
                  >
                    Sluiten
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </PageContainer>
    </>
  );
}
