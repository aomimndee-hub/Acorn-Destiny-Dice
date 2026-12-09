import OBR, { Player } from "@owlbear-rodeo/sdk";
import { useEffect, useMemo, useState } from "react";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Dialog from "@mui/material/Dialog";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Slider from "@mui/material/Slider";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useTheme } from "@mui/material/styles";

import CloseIcon from "@mui/icons-material/CloseRounded";
import LockIcon from "@mui/icons-material/LockRounded";

import {
  DEFAULT_RULE,
  RIG_KEY,
  RigOp,
  RigRule,
  RigRules,
  getDieMax,
  getRigRange,
  useRigStore,
} from "./rig";

const OP_LABELS: Record<RigOp, string> = {
  lt: "ต่ำกว่า (<)",
  le: "น้อยกว่าหรือเท่ากับ (≤)",
  gt: "มากกว่า (>)",
  ge: "มากกว่าหรือเท่ากับ (≥)",
  eq: "เท่ากับ (=)",
};

const PREVIEW_TYPES = ["D4", "D6", "D8", "D10", "D12", "D20", "D100"] as const;

function saveRules(rules: RigRules) {
  useRigStore.getState().setRules(rules);
  OBR.room.setMetadata({ [RIG_KEY]: rules }).catch(() => {});
}

function RuleEditor({
  rule,
  onChange,
  onReset,
}: {
  rule: RigRule;
  onChange: (rule: RigRule) => void;
  onReset: () => void;
}) {
  const [nText, setNText] = useState(String(rule.n));
  const [chance, setChance] = useState(rule.p);

  const preview = PREVIEW_TYPES.map((type) => {
    const range = getRigRange(rule, getDieMax(type));
    return range
      ? `${type}: ${range[0]}–${range[1]} = ${rule.p}%`
      : `${type}: สุ่มปกติ`;
  });

  return (
    <Stack gap={2}>
      <FormControlLabel
        control={
          <Switch
            checked={rule.on}
            onChange={(e) => onChange({ ...rule, on: e.target.checked })}
          />
        }
        label="เปิดใช้งานกฎนี้"
      />
      <TextField
        select
        size="small"
        label="ผลของเต๋าแต่ละลูกต้อง"
        value={rule.op}
        onChange={(e) => onChange({ ...rule, op: e.target.value as RigOp })}
      >
        {(Object.keys(OP_LABELS) as RigOp[]).map((op) => (
          <MenuItem key={op} value={op}>
            {OP_LABELS[op]}
          </MenuItem>
        ))}
      </TextField>
      <TextField
        size="small"
        label="ตัวเลข"
        type="number"
        value={nText}
        inputProps={{ min: 1, max: 100 }}
        onChange={(e) => {
          setNText(e.target.value);
          const n = parseInt(e.target.value);
          if (!isNaN(n) && n >= 1 && n <= 100) {
            onChange({ ...rule, n });
          }
        }}
      />
      <Box px={1}>
        <Typography variant="body2" gutterBottom>
          โอกาสที่ผลจะเข้าเงื่อนไข: {chance}%
        </Typography>
        <Slider
          value={chance}
          min={0}
          max={100}
          step={5}
          valueLabelDisplay="auto"
          onChange={(_, value) => setChance(value as number)}
          onChangeCommitted={(_, value) =>
            onChange({ ...rule, p: value as number })
          }
        />
      </Box>
      <Box>
        <Typography variant="caption" color="text.secondary">
          ผลต่อเต๋าแต่ละชนิด
        </Typography>
        {preview.map((line) => (
          <Typography key={line} variant="body2">
            {line}
          </Typography>
        ))}
      </Box>
      <Typography variant="caption" color="text.secondary">
        ผลถูกกำหนดก่อนทอย แล้วเต๋า 3D จะตกลงให้หน้านั้นหงายขึ้น
        และตัวเลขที่ใช้นับมาจากหน้าเต๋าจริง d100 คิดเป็นผลรวมทั้งหมด 1–100
      </Typography>
      <Typography variant="caption" color="text.secondary">
        กฎรายคนมาก่อนกฎ "ทุกคน" ถ้าไม่อยากให้ DM โดนล็อก ให้เลือก
        "ตัวฉันเอง (DM)" แล้วเปิดสวิตช์และปิดสวิตช์อีกครั้ง 1 รอบ
      </Typography>
      <Button onClick={onReset} color="inherit">
        รีเซ็ตกฎนี้
      </Button>
    </Stack>
  );
}

/** GM only controls to rig the dice rolls of the players */
export function RigControls() {
  const role = useRigStore((state) => state.role);
  const rules = useRigStore((state) => state.rules);
  const myId = useRigStore((state) => state.playerId);

  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("*");
  const [players, setPlayers] = useState<Player[]>([]);

  useEffect(() => {
    OBR.party.getPlayers().then(setPlayers);
  }, []);
  useEffect(() => OBR.party.onChange(setPlayers), []);

  const targets = useMemo(() => {
    const list: { id: string; name: string }[] = [
      { id: "*", name: "ทุกคน (รวม DM)" },
    ];
    if (myId) {
      list.push({ id: myId, name: "ตัวฉันเอง (DM)" });
    }
    for (const player of players) {
      if (player.id !== myId && !list.some((t) => t.id === player.id)) {
        list.push({ id: player.id, name: player.name });
      }
    }
    return list;
  }, [players, myId]);

  if (role !== "GM") {
    return null;
  }

  const rule = rules[target] || DEFAULT_RULE;
  const activeCount = Object.values(rules).filter((r) => r.on).length;
  const mine = myId ? rules[myId] || rules["*"] : undefined;
  const mineText =
    mine && mine.on
      ? `การทอยของคุณตอนนี้: ${OP_LABELS[mine.op]} ${mine.n} โอกาส ${mine.p}%`
      : "การทอยของคุณตอนนี้: สุ่มปกติ (ไม่มีกฎที่เปิดอยู่)";

  function handleChange(next: RigRule) {
    saveRules({ ...rules, [target]: next });
  }

  function handleReset() {
    const next = { ...rules };
    delete next[target];
    saveRules(next);
  }

  return (
    <>
      <Tooltip title="ล็อกผลเต๋า (DM)" placement="top" disableInteractive>
        <IconButton
          onClick={() => setOpen(true)}
          color={activeCount > 0 ? "primary" : "default"}
        >
          <LockIcon />
        </IconButton>
      </Tooltip>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        fullScreen
        PaperProps={{
          sx: {
            bgcolor:
              theme.palette.mode === "dark"
                ? "rgba(34, 38, 57, 0.98)"
                : "rgba(241, 243, 249, 0.98)",
          },
        }}
      >
        <Stack p={2} gap={2} sx={{ overflowY: "auto" }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between">
            <Typography variant="h6">ล็อกผลเต๋า (เฉพาะ DM)</Typography>
            <IconButton onClick={() => setOpen(false)}>
              <CloseIcon />
            </IconButton>
          </Stack>
          <Typography variant="body2" color="text.secondary">
            {mineText}
          </Typography>
          <TextField
            select
            size="small"
            label="ควบคุมเต๋าของ"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            {targets.map((t) => (
              <MenuItem key={t.id} value={t.id}>
                {t.name}
                {rules[t.id] && rules[t.id].on ? "  🔒" : ""}
              </MenuItem>
            ))}
          </TextField>
          <RuleEditor
            key={target}
            rule={rule}
            onChange={handleChange}
            onReset={handleReset}
          />
        </Stack>
      </Dialog>
    </>
  );
}
