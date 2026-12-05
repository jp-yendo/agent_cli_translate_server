import {
    Alert,
    Button,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    List,
    ListItemButton,
    ListItemText,
    Stack,
    Typography,
} from '@mui/material';
import { useTranslation } from 'react-i18next';

// モデル一覧から 1 件を選ぶダイアログ
// 一覧の取得は呼び出し側で行い、本コンポーネントは取得中 / 失敗 / 空 / 一覧の表示と選択のみを担う

export type ModelSelectDialogProps = {
    open: boolean;
    loading: boolean;
    error: string | null;
    models: string[];
    selected: string | null;
    onSelect(model: string): void;
    onClose(): void;
};

export default function ModelSelectDialog({
    open,
    loading,
    error,
    models,
    selected,
    onSelect,
    onClose,
}: ModelSelectDialogProps) {
    const { t } = useTranslation();

    return (
        <Dialog open={open} onClose={onClose} fullWidth maxWidth='xs'>
            <DialogTitle>{t('server.modelDialogTitle')}</DialogTitle>
            <DialogContent dividers>
                {loading && (
                    <Stack direction='row' spacing={1.5} sx={{ alignItems: 'center', py: 2 }}>
                        <CircularProgress size={20} />
                        <Typography variant='body2'>{t('server.modelDialogLoading')}</Typography>
                    </Stack>
                )}
                {!loading && error && <Alert severity='error'>{t('server.modelDialogError', { error })}</Alert>}
                {!loading && !error && models.length === 0 && (
                    <Typography variant='body2' sx={{ color: 'text.secondary', py: 1 }}>
                        {t('server.modelDialogEmpty')}
                    </Typography>
                )}
                {!loading && !error && models.length > 0 && (
                    <List dense disablePadding>
                        {models.map(model => (
                            <ListItemButton key={model} selected={model === selected} onClick={() => onSelect(model)}>
                                <ListItemText primary={model} />
                            </ListItemButton>
                        ))}
                    </List>
                )}
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{t('server.cancel')}</Button>
            </DialogActions>
        </Dialog>
    );
}
