using EPDM.Interop.epdm;
using Interface;
using Scripts;
using SolidWorks.Interop.sldworks;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using static System.Net.WebRequestMethods;

namespace PdmThumbnailService
{
    public class Program
    {
        // FIELDS
        public static string usageError = "Usage: PdmThumbnailService.exe <update|approve> [maxPack]";

        // METHODS
        public static int Main(string[] args)
        {
            string[] commands = { "update", "approve", "distinta", "configs", "distinta2" };

            int run = -1;
            for(int i = 0; i < commands.Length; i++)
            {
                if (args[0].Trim().Equals(commands[i]))
                {
                    run = i;
                    break;
                }

            }

            if(run == -1)
            {
                Console.WriteLine(usageError);
                return 0;
            }

            switch (run)
            {
                case 0:
                    RunUpdate(args[1]);
                    break;
                case 2:
                    RunDistinta(args[1], args.Length > 2 ? args[2] : "flat", args.Length > 3 ? args[3] : "Default");
                    break;
                case 3:
                    RunConfigurations(args[1]);
                    break;
                case 4:
                    RunDistinta2(args[1], args.Length > 2 ? args[2] : "Default");
                    break;
                default:
                    Console.WriteLine(usageError);
                    break;

            }
            return 0;
        }

    public static string GetFileNameFromPdmId(IEdmVault5 vault, int fileId)
    {
        if (vault == null || !vault.IsLoggedIn)
            throw new InvalidOperationException("Vault is not initialized or logged in.");

        IEdmFile5 file = (IEdmFile5)vault.GetObject(EdmObjectType.EdmObject_File, fileId);

        return file?.Name;
    }

        public static string to12Digits(string name)
    {
            /*
            if (name.Length == 12)
                return name;

            if (name.Length > 12)
                return "CODICE ERRAT";

            int addChars = 12 - name.Length;

            System.Text.StringBuilder str = new System.Text.StringBuilder(name);

            for(int i = 0; i < addChars; i++)
            {
                str.Append(' ');
            }
        */
            return name;
    }

    // viewMode: "flat" (default) = leaves only, same as always - every call this codebase already
    // makes (pdmBomCli.ts's getPdmBom, so /distinta/compare and /hv/bom) omits the arg and keeps
    // getting exactly this. "tree" = every row (including non-leaf "Pro" assemblies), each with
    // its own per-parent quantity AND its cumulative total quantity, for a tree-view toggle - see
    // TreeBom.
    public static void RunDistinta(string part, string viewMode = "flat",string configuration = "Default", bool skipEmpty = true)
    {
            SQL sql = new SQL();
            PDM pdm = new PDM(sql, true);

            IEdmVault11 vault2 = (IEdmVault11)pdm.vault;
            IEdmBomMgr2 bomMgr = (IEdmBomMgr2)vault2.CreateUtility(EdmUtility.EdmUtil_BomMgr);

            EdmBomLayout2[] layouts;
            bomMgr.GetBomLayouts2(out layouts);

            PDMObject obj = pdm.searchFile(part);

            if(obj == null)
            {
                Console.WriteLine("======================= BOM START ===========================");
                Console.WriteLine("0 1 1 "+part);
                Console.WriteLine("1 1 1 MANCA_3D");
                Console.WriteLine("======================= BOM END ===========================");
                return;
            }
            IEdmFile11 file = (IEdmFile11)obj.file;

            //THE FIRST PARAM OF GETCOMPUTED BOM IS THE AVALIABLE BOM LAYOUT.
            IEdmBomView3 bomView = (IEdmBomView3)file.GetComputedBOM("BOM", 0, configuration, (int)EdmBomFlag.EdmBf_AsBuilt + (int)EdmBomFlag.EdmBf_ShowSelected);

            object[] rows;
            bomView.GetRows(out rows);

            IEdmBomCell ppoRow = default(IEdmBomCell);

            bool showDescription = false;

            int emptyCount = 0;

            List<string> bom = new List<string>();

            for(int i = 0; i < rows.Length; i++)
            {
                EdmBomColumn[] ppoColumns = null;
                bomView.GetColumns(out ppoColumns);

                ppoRow = (IEdmBomCell)rows[i];
                int level = ppoRow.GetTreeLevel();

                StringBuilder sb = new StringBuilder();
                sb.Append(level);
                for(int j = 0; j < ppoColumns.Length; j++)
                {

                    if (j == 0 || j == 2 && showDescription || j == 3)
                    {

                        object response;
                        object computedValue;
                        string cfg;
                        bool readOnly;

                        ppoRow.GetVar(ppoColumns[j].mlVariableID,ppoColumns[j].meType, out response,out computedValue, out cfg, out readOnly) ;

                        // GetVar's out params come back as whatever native COM type the BOM
                        // variable happens to hold (e.g. a plain Int32 for a whole-number
                        // quantity) rather than always a string, so a hard (string) cast throws
                        // on some rows - Convert.ToString handles any of them uniformly.
                        string val = Convert.ToString(response) ?? "";
                        string cVal = Convert.ToString(computedValue) ?? "";

                        if (val.Length == 0)
                        {
                            if (j == 0)
                            {
                                emptyCount++;
                                val = $"VUOTO {emptyCount}";
                                if (skipEmpty)
                                {
                                    val = "skip";
                                    sb = new StringBuilder("skip");
                                    continue;
                                }
                            }
                            else
                                continue;
                        }

                        if (val.Length !=12 && j == 0 )
                            val = to12Digits(val);

                        sb.Append(" "+val);


                    }
                }
                string item = sb.ToString();
                if(!item.Contains("skip"))
                bom.Add(item);
            }

            List<string> output = viewMode == "tree" ? TreeBom(bom) : FlattenBom(bom);

            Console.WriteLine($"======================= {part} ===========================");
            Console.WriteLine("======================= BOM START ===========================");

            if (viewMode == "tree")
            {
                // Already fully formatted ("{level} {ownQty} {totalQty} {code}") - tree mode's own
                // parser on the Node side needs the level/quantities, unlike flat mode below.
                foreach (var item in output)
                {
                    Console.WriteLine(item);
                }
            }
            else
            {
                foreach (var item in output)
                {
                    string[] line = item.Trim().Split(new[] { ' ' }, 3, StringSplitOptions.RemoveEmptyEntries);

                    Console.WriteLine(line[1] + ' ' + line[2]);
                }
            }

            Console.WriteLine("======================= BOM END ===========================");
        }

    // Every caption the "BOM" layout exposes, confirmed live against the vault (see git history
    // for the one-off RunInspectBom diagnostic this was derived from): CODICE, REV, DESCRIZIONE,
    // QTA (EdmBomCol_RefCount, not a Variable column), IT_SURFACE_TREATMENT, IT_THERMAL_TREATMENT,
    // IT_MATERIAL_CODE, ROW_DIMENSION, TOTAL_WEIGHT, COST - no "Type" column exists in this layout.
    private static readonly string[] Distinta2Captions =
    {
        "CODICE", "REV", "DESCRIZIONE", "QTA", "IT_SURFACE_TREATMENT", "IT_THERMAL_TREATMENT",
        "IT_MATERIAL_CODE", "ROW_DIMENSION", "TOTAL_WEIGHT", "COST",
    };

    // One BOM row's full set of fields, captured alongside the plain "{level} {code} {qty}"
    // string ComputeQuantities already knows how to turn into correct per-leaf totals (summed
    // across every branch a part occurs in) - these extra fields never depend on tree position
    // (two occurrences of the same part share the same description/material/etc.), so they're
    // looked up by zipping this list with ComputeQuantities(bom)'s same-order, same-length result
    // rather than re-keying by code (which would break on the rare "VUOTO N" placeholder code).
    private class Distinta2Row
    {
        public string Rev = "";
        public string Description = "";
        public string SurfaceTreatment = "";
        public string ThermalTreatment = "";
        public string MaterialCode = "";
        public string RowDimension = "";
        public string TotalWeight = "";
        public string Cost = "";
    }

    /**
     * Copy of RunDistinta's flat-view path, extended to pull every column the "BOM" layout
     * exposes (see Distinta2Captions) instead of just CODICE/QTA - description, revision,
     * surface/thermal treatment, material code, row dimension, total weight, and cost.
     * Resolves each field by the column's caption rather than a hardcoded index, so it still
     * works if the layout's column order ever changes. Emits one pipe-delimited line per leaf
     * line - "|" rather than space, since DESCRIZIONE and the rare "VUOTO N" placeholder code
     * both legitimately contain spaces. TOTAL_WEIGHT/ROW_DIMENSION come back as e.g. "24.155 Kg"/
     * "0.943 mq" (unit-suffixed, period decimal) and COST as e.g. "135,7413" (comma decimal,
     * Italian) - both left as raw text for the Node-side parser to normalize.
     */
    public static void RunDistinta2(string part, string configuration = "Default", bool skipEmpty = true)
    {
        SQL sql = new SQL();
        PDM pdm = new PDM(sql, true);

        IEdmVault11 vault2 = (IEdmVault11)pdm.vault;
        IEdmBomMgr2 bomMgr = (IEdmBomMgr2)vault2.CreateUtility(EdmUtility.EdmUtil_BomMgr);

        EdmBomLayout2[] layouts;
        bomMgr.GetBomLayouts2(out layouts);

        PDMObject obj = pdm.searchFile(part);

        Console.WriteLine($"======================= {part} ===========================");
        Console.WriteLine("======================= BOM START ===========================");

        if (obj == null)
        {
            // Same two-line "not found" sentinel as RunDistinta (root + MANCA_3D) - getPdmBom's
            // flat parser already knows to drop a leading row whose code equals the queried part,
            // leaving just MANCA_3D as a visible, flaggable BOM line.
            Console.WriteLine($"{part}|1||||||||");
            Console.WriteLine("MANCA_3D|1||||||||");
            Console.WriteLine("======================= BOM END ===========================");
            return;
        }
        IEdmFile11 file = (IEdmFile11)obj.file;

        IEdmBomView3 bomView = (IEdmBomView3)file.GetComputedBOM("BOM", 0, configuration, (int)EdmBomFlag.EdmBf_AsBuilt + (int)EdmBomFlag.EdmBf_ShowSelected);

        EdmBomColumn[] ppoColumns;
        bomView.GetColumns(out ppoColumns);

        // Caption -> column index, resolved once rather than per row/column.
        var columnIndex = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (int j = 0; j < ppoColumns.Length; j++)
        {
            string caption = (ppoColumns[j].mbsCaption ?? "").Trim();
            if (caption.Length > 0 && !columnIndex.ContainsKey(caption))
            {
                columnIndex[caption] = j;
            }
        }

        string GetField(IEdmBomCell row, string caption)
        {
            if (!columnIndex.TryGetValue(caption, out int j))
            {
                return "";
            }
            object response, computedValue;
            string cfg;
            bool readOnly;
            row.GetVar(ppoColumns[j].mlVariableID, ppoColumns[j].meType, out response, out computedValue, out cfg, out readOnly);
            return Convert.ToString(response) ?? "";
        }

        object[] rows;
        bomView.GetRows(out rows);

        int emptyCount = 0;
        List<string> bom = new List<string>();
        List<Distinta2Row> extras = new List<Distinta2Row>();

        for (int i = 0; i < rows.Length; i++)
        {
            IEdmBomCell ppoRow = (IEdmBomCell)rows[i];
            int level = ppoRow.GetTreeLevel();

            string code = GetField(ppoRow, "CODICE");
            if (code.Length == 0)
            {
                emptyCount++;
                code = $"VUOTO {emptyCount}";
                if (skipEmpty)
                {
                    continue;
                }
            }
            if (code.Length != 12)
            {
                code = to12Digits(code);
            }

            string qtyText = GetField(ppoRow, "QTA");
            if (qtyText.Length == 0)
            {
                qtyText = "1";
            }

            bom.Add($"{level} {code} {qtyText}");
            extras.Add(new Distinta2Row
            {
                Rev = GetField(ppoRow, "REV"),
                Description = GetField(ppoRow, "DESCRIZIONE"),
                SurfaceTreatment = GetField(ppoRow, "IT_SURFACE_TREATMENT"),
                ThermalTreatment = GetField(ppoRow, "IT_THERMAL_TREATMENT"),
                MaterialCode = GetField(ppoRow, "IT_MATERIAL_CODE"),
                RowDimension = GetField(ppoRow, "ROW_DIMENSION"),
                TotalWeight = GetField(ppoRow, "TOTAL_WEIGHT"),
                Cost = GetField(ppoRow, "COST"),
            });
        }

        List<BomQtyRow> computed = ComputeQuantities(bom);
        for (int i = 0; i < computed.Count; i++)
        {
            BomQtyRow row = computed[i];
            if (!row.IsLeaf)
            {
                continue;
            }
            Distinta2Row extra = extras[i];
            Console.WriteLine(string.Join(
                "|",
                row.Code,
                row.TotalQty.ToString(CultureInfo.InvariantCulture),
                extra.Description,
                extra.Rev,
                extra.SurfaceTreatment,
                extra.ThermalTreatment,
                extra.MaterialCode,
                extra.RowDimension,
                extra.TotalWeight,
                extra.Cost
            ));
        }

        Console.WriteLine("======================= BOM END ===========================");
    }

    // Lists the SOLIDWORKS configurations PDM knows about for `part`, so the Distinta page can
    // offer a dropdown instead of always passing "Default" to RunDistinta's new `configuration`
    // param. IEdmFile11.GetConfigurations returns an EdmStrLst5 (EPDM's own string-list COM type,
    // same linked-list-style enumeration as search results elsewhere in PDM.cs) rather than a
    // plain array - GetHeadPosition()/GetNext(pos) walks it until pos comes back null.
    public static void RunConfigurations(string part)
    {
            SQL sql = new SQL();
            PDM pdm = new PDM(sql, true);

            PDMObject obj = pdm.searchFile(part);

            Console.WriteLine($"======================= {part} ===========================");
            Console.WriteLine("======================= CONFIGS START ===========================");

            if (obj != null)
            {
                IEdmFile11 file = (IEdmFile11)obj.file;

                object versionInfo = null;
                IEdmStrLst5 configs = file.GetConfigurations(ref versionInfo);

                if (configs != null && !configs.IsEmpty)
                {
                    // EPDM's linked-list enumeration: GetNext mutates poPos's own internal state
                    // in place (it's a COM interface reference, not a .NET byref) rather than
                    // ever becoming a null .NET reference - IsNull is the real end-of-list flag.
                    IEdmPos5 pos = configs.GetHeadPosition();
                    while (pos != null && !pos.IsNull)
                    {
                        string name = configs.GetNext(pos);
                        Console.WriteLine(name);
                    }
                }
            }

            Console.WriteLine("======================= CONFIGS END ===========================");
        }

        public static List<string> FixQnt(List<string> bom)
        {
            for(int i = 0; i < bom.Count; i++)
            {
                string[] line = bom[i].Trim().Split(' ');
                int qnt;
                int.TryParse(line[2], out qnt);
            }
            return bom;
        }

        private class BomQtyRow
        {
            public int Level;
            public string Code = "";
            public double OwnQty;
            public double TotalQty;
            public bool IsLeaf;
        }

        // multiplier[level] = how many of the assembly AT that level are needed overall (the
        // product of every ancestor's own quantity above it) - a row's real total quantity is its
        // own quantity times multiplier[its level], not just its own quantity. Shared by FlattenBom
        // (leaves only) and TreeBom (every row) so both agree on the same quantity math.
        private static List<BomQtyRow> ComputeQuantities(List<string> bom)
        {
            List<BomQtyRow> result = new List<BomQtyRow>();

            bom = FixQnt(bom);
            if (bom == null || bom.Count == 0)
                return result;

            var multiplier = new Dictionary<int, double> { [0] = 1 };

            for (int i = 0; i < bom.Count; i++)
            {
                string[] parts = bom[i].Trim().Split(new[] { ' ' }, 3, StringSplitOptions.RemoveEmptyEntries);
                int currentLevel = GetLevel(bom[i]);

                if (!double.TryParse(parts[2], NumberStyles.Any, CultureInfo.InvariantCulture, out double ownQty))
                    ownQty = 1;

                double ancestorMultiplier = multiplier.TryGetValue(currentLevel, out double m) ? m : 1;
                double totalQty = ownQty * ancestorMultiplier;

                bool isLeaf = i == bom.Count - 1 || GetLevel(bom[i + 1]) <= currentLevel;

                if (!isLeaf)
                {
                    // Children one level down inherit this item's accumulated quantity.
                    multiplier[currentLevel + 1] = totalQty;
                }

                result.Add(new BomQtyRow
                {
                    Level = currentLevel,
                    Code = parts[1],
                    OwnQty = ownQty,
                    TotalQty = totalQty,
                    IsLeaf = isLeaf,
                });
            }

            return result;
        }

        public static List<string> FlattenBom(List<string> bom)
        {
            List<string> flatBom = new List<string>();
            foreach (var row in ComputeQuantities(bom))
            {
                if (row.IsLeaf)
                {
                    flatBom.Add($"{row.Level} {row.Code} {row.TotalQty.ToString(CultureInfo.InvariantCulture)}");
                }
            }
            return flatBom;
        }

        // Every row (not just leaves), each printed as "{level} {ownQty} {totalQty} {code}" -
        // code goes last (and can itself contain a space, e.g. "VUOTO 1") so the Node-side parser
        // can unambiguously take the first 3 tokens as numbers and join everything after as code.
        public static List<string> TreeBom(List<string> bom)
        {
            List<string> treeLines = new List<string>();
            foreach (var row in ComputeQuantities(bom))
            {
                treeLines.Add(
                    $"{row.Level} {row.OwnQty.ToString(CultureInfo.InvariantCulture)} {row.TotalQty.ToString(CultureInfo.InvariantCulture)} {row.Code}"
                );
            }
            return treeLines;
        }

        private static int GetLevel(string line)
        {
            string[] parts = line.Trim().Split(' ');

            int.TryParse(parts[0], out int level);
            return level;
        }

        public static void RunUpdate(string maxPack)
    {
       Console.WriteLine("UPDATE.");
                SW sw = new SW();
                SQL sql = new SQL();
                PDM pdm = new PDM(sql,true);
            try
            {
                int files2Update;

                bool maxPackOk = int.TryParse(maxPack, out files2Update);

                if (!maxPackOk)
                    return;


                // THIS UPDATES ONE FILE
                List<DB.queue> list = sql.conn.Table<DB.queue>().Take(files2Update).ToList();
                foreach(var file in list)
                {
                    Update up = new Update(sw, pdm, sql, file.path);
                    up.Begin();

                }

            }
            catch (Exception e)
            {
                Console.WriteLine(e.Message);
                Console.WriteLine(e.StackTrace);
            }
            finally
            {
                sql.conn.Close();
                sw.swApp.ExitApp();
                
            }


    }

}
    }
