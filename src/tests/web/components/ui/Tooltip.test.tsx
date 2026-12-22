import { describe, test, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Tooltip } from '@/web/components/ui/Tooltip';
import { HelpTip } from '@/web/components/form/HelpTip';
import userEvent from '@testing-library/user-event';

describe('Tooltip', () => {
  test('도움말은 키보드로 열고 Escape와 Space로 조작된다', async () => {
    const user = userEvent.setup();
    render(<HelpTip text="도움말 내용" />);
    await user.tab();
    const trigger = screen.getByRole('button', { name: '도움말' });
    expect(trigger).toHaveAccessibleDescription('도움말 내용');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    await user.keyboard(' ');
    expect(trigger).toHaveAccessibleDescription('도움말 내용');
    await user.keyboard(' ');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
  test('포커스 중 마우스가 떠나도 설명은 유지된다', async () => {
    const user = userEvent.setup();
    render(<HelpTip text="도움말 내용" />);
    await user.tab();
    const trigger = screen.getByRole('button', { name: '도움말' });
    expect(trigger).toHaveFocus();
    fireEvent.mouseEnter(trigger);
    fireEvent.mouseLeave(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent('도움말 내용');
  });
  test('Escape는 다른 곳에 포커스가 있어도 열린 설명을 닫는다', () => {
    render(<><input aria-label="입력" /><Tooltip label="설명입니다"><span>용어</span></Tooltip></>);
    screen.getByRole('textbox').focus();
    fireEvent.mouseEnter(screen.getByRole('button', { name: '용어' }));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
  test('클릭으로 설명을 열고 다시 닫는다', () => {
    render(<Tooltip label="설명입니다"><span>용어</span></Tooltip>);
    const trigger = screen.getByRole('button', { name: '용어' });
    fireEvent.click(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent('설명입니다');
    expect(trigger).toHaveAttribute('aria-describedby', screen.getByRole('tooltip').id);
    fireEvent.click(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
  test('기본 상태에서는 role=tooltip 요소가 렌더링되지 않는다', () => {
    render(
      <Tooltip label="설명입니다">
        <span>용어</span>
      </Tooltip>
    );
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  test('포커스를 받으면 role=tooltip 요소가 나타나고 트리거가 aria-describedby로 연결된다', () => {
    render(
      <Tooltip label="설명입니다">
        <span>용어</span>
      </Tooltip>
    );
    const trigger = screen.getByText('용어').parentElement!; // tabIndex를 가진 포커스 가능 래퍼
    fireEvent.focus(trigger);

    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('설명입니다');
    expect(trigger).toHaveAttribute('aria-describedby', tooltip.id);
  });

  test('포커스가 벗어나면(blur) 툴팁이 사라진다', () => {
    render(
      <Tooltip label="설명입니다">
        <span>용어</span>
      </Tooltip>
    );
    const trigger = screen.getByText('용어').parentElement!;
    fireEvent.focus(trigger);
    fireEvent.blur(trigger);

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  test('마우스 hover로도 나타나고 mouseLeave로 사라진다', () => {
    render(
      <Tooltip label="설명입니다">
        <span>용어</span>
      </Tooltip>
    );
    const trigger = screen.getByText('용어');
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    fireEvent.mouseLeave(trigger.parentElement!);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});
